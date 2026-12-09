import streamDeck, {
  action,
  KeyAction,
  KeyDownEvent,
  KeyUpEvent,
  SingletonAction,
  DidReceiveSettingsEvent,
  SendToPluginEvent,
  WillAppearEvent,
  WillDisappearEvent,
} from "@elgato/streamdeck";
import type { JsonValue } from "@elgato/utils";
import { DataSourcePayload, DataSourceResult } from "../types/sdpi";
import { getSteam, getSteamRunning, reloadSteam, tryGetSteam } from "../services/steam-singleton";
import { compositeAppIcon } from "../services/image-compositor";
import type { Steam } from "../services/steam";
import type { AppUpdateState } from "../services/steam-content";
import { isShortcutId } from "../services/steam-shortcuts";

type ActionMode = "launch" | "close" | "news" | "properties" | "store" | "community" | "validate" | "none";
type Gesture = "press" | "doublePress" | "hold";

type GestureSettings = {
  action?: ActionMode;
  params?: string;
  /** Account to launch the app as; missing or `CURRENT_ACCOUNT` = whoever is signed in. */
  accountName?: string;
};

type Settings = {
  name: string;
  id: string;
} & { [gesture in Gesture]?: GestureSettings };

/** Settings up to version 0.1.5, when a key only had a press. */
type OldSettings = { actionMode?: ActionMode; params?: string; accountName?: string };

// Keep in step with the defaults in ui/app.html.
const DEFAULT_ACTIONS: Record<Gesture, ActionMode> = { press: "launch", doublePress: "news", hold: "close" };

// Value of the "Account" setting that means "do not switch account".
const CURRENT_ACCOUNT = "@current";

// Changes arrive through Steam's log (see `checkRunningApp`); this only catches a missed one.
const FALLBACK_POLL_INTERVAL_MS = 30000;

// How long a launched app is shown as running before Steam has confirmed it.
// Steam needs about three seconds to start a game; if the game shows up later
// than this, the keys simply follow Steam's report then.
const LAUNCH_CONFIRM_TIMEOUT_MS = 10000;

// The key of an app being downloaded is animated: one frame this often, the
// wave repeating after `WAVE_FRAMES` frames. The download progress is read
// once every `DOWNLOAD_PROGRESS_EVERY_FRAMES` frames.
const DOWNLOAD_FRAME_INTERVAL_MS = 100;
const WAVE_FRAMES = 16;
const DOWNLOAD_PROGRESS_EVERY_FRAMES = 10;

// A second press within this time makes it a double press.
const DOUBLE_PRESS_MS = 300;

// How long a key is held for its hold action. Closing the app takes longer, and a ring
// shows it. The ring only appears after a moment, so a normal press does not flash it.
const HOLD_MS = 500;
const HOLD_TO_CLOSE_MS = 2000;
const HOLD_RING_DELAY_MS = 300;
const HOLD_FRAME_INTERVAL_MS = 100;

// What a key can do with a non-Steam game: Steam has no pages for one.
const SHORTCUT_ACTIONS = new Set<ActionMode>(["launch", "close", "none"]);

function actionOf(settings: Settings, gesture: Gesture): ActionMode {
  const action = settings[gesture]?.action ?? DEFAULT_ACTIONS[gesture];
  return isShortcutId(settings.id ?? "") && !SHORTCUT_ACTIONS.has(action) ? "none" : action;
}

/**
 * Settings of a key set up before it had gestures, changed so that it keeps doing what
 * it did. Returns null when there is nothing to change.
 */
function upgradeSettings(settings: Settings & OldSettings): Settings | null {
  const { actionMode, params, accountName, ...current } = settings;
  if (actionMode === undefined && params === undefined && accountName === undefined) return null;

  const upgraded: Settings = { ...current, press: { action: actionMode, params, accountName, ...current.press } };
  // A key that only opened a page keeps doing just that.
  if (actionMode && actionMode !== "launch") {
    upgraded.doublePress ??= { action: "none" };
    upgraded.hold ??= { action: "none" };
  }
  return upgraded;
}

/**
 * Launch an installed Steam app, close it, or open one of its Steam pages. A press, a
 * double press and holding the key each have their own action.
 *
 * Icons are in colour. While Steam runs an app, only that app keeps its colour
 * and the others are grayed out. An app that needs an update, is being updated
 * or has its update paused shows it: a badge while it waits, and while it downloads
 * a gray icon that fills up with its colours.
 *
 * The key of an app that is no longer installed is dark gray and crossed out, so it
 * can be told apart and removed (a plugin cannot remove a key itself). Launching a
 * Steam app from it opens Steam's install dialog instead.
 */
@action({ UUID: "com.humhunch.superior-steam.run-app" })
export class App extends SingletonAction<Settings> {
  private pollTimer: NodeJS.Timeout | null = null;
  private polling = false;
  /** App Steam is running, `"0"` when none. */
  private runningAppId = "0";

  // App launched from a key that Steam has not reported as running yet. Steam takes
  // a few seconds to start a game, and the key should not wait for that.
  private launchingAppId: string | null = null;
  private launchingTimer: NodeJS.Timeout | null = null;

  // What Steam is doing about each app's update, and how far its download is (0 to 1).
  private updateStates = new Map<string, AppUpdateState>();
  /** Whether `updateStates` was read: until then no app is taken to be uninstalled. */
  private updateStatesRead = false;
  /** Non-Steam games on visible keys that were removed from Steam or whose program is gone. */
  private unplayableShortcuts = new Set<string>();
  private downloadProgress = new Map<string, number>();
  // Chunks per depot, as Steam logged them; needed to turn its download state into progress.
  private depotChunks = new Map<string, number>();
  private downloadTimer: NodeJS.Timeout | null = null;
  private wavePhase = 0;

  /** Keys that are down and have not done anything yet. */
  private pressed = new Set<string>();

  /** Presses that may still become a double press (action ID -> timer). */
  private presses = new Map<string, NodeJS.Timeout>();

  /** Keys that will do their hold action if they stay down (action ID -> hold). */
  private holds = new Map<string, { timer: NodeJS.Timeout; progress?: number }>();

  /** App shown on each visible key (action ID -> app ID). */
  private keyApps = new Map<string, string>();

  /** Last image sent to each key, so an unchanged icon is not sent (and redrawn) again. */
  private shownImages = new Map<string, string>();

  /**
   * The app to keep in colour: the one Steam runs, else the one being launched.
   */
  private get activeAppId(): string | null {
    if (this.runningAppId !== "0") return this.runningAppId;
    return this.launchingAppId;
  }

  private async buildIcon(steam: Steam, appId: string, actionId: string): Promise<string | null> {
    const iconBase64 = await steam.getAppIconBase64(appId);
    const updateState = this.shownUpdateState(appId);
    if (!iconBase64 && updateState !== "uninstalled") return null;

    const activeAppId = this.activeAppId;
    const grayscale = activeAppId !== null && activeAppId !== appId;
    const holdProgress = this.holds.get(actionId)?.progress;
    if (iconBase64 && !grayscale && updateState === "none" && holdProgress === undefined) return iconBase64;

    return compositeAppIcon(iconBase64, {
      grayscale,
      updateState,
      progress: this.downloadProgress.get(appId),
      wavePhase: this.wavePhase / WAVE_FRAMES,
      holdProgress,
    });
  }

  /**
   * Whether the app has no files to start: a Steam app Steam has not installed (or has
   * removed), or a non-Steam game that cannot be started any more.
   */
  private isUninstalled(appId: string): boolean {
    if (isShortcutId(appId)) return this.unplayableShortcuts.has(appId);
    // Steam has a state for every app it has installed; one it logged as removed
    // keeps that until it is installed again.
    return this.updateStatesRead && (this.updateStates.get(appId) ?? "uninstalled") === "uninstalled";
  }

  /**
   * The update state to draw on an app's key. Nothing is downloaded while Steam is off.
   */
  private shownUpdateState(appId: string): AppUpdateState {
    if (this.isUninstalled(appId)) return "uninstalled";
    const state = this.updateStates.get(appId) ?? "none";
    return state === "updating" && !getSteamRunning() ? "pending" : state;
  }

  /**
   * Steam reported apps needing, getting, pausing or finishing an update, or
   * (`depotStarted`) that it starts downloading a depot.
   */
  async updateStatesChanged(changes: Map<string, AppUpdateState>, depotStarted: boolean): Promise<void> {
    for (const [appId, state] of changes) {
      this.updateStates.set(appId, state);
      if (state === "none" || state === "pending" || state === "uninstalled") {
        this.downloadProgress.delete(appId);
      }
    }

    try {
      const steam = await tryGetSteam();
      if (!steam) return;

      if (depotStarted) this.depotChunks = (await steam.getUpdateStates()).depotChunks;
      if (changes.size === 0) return;

      await this.readDownloadProgress(steam);
      await this.showIcons(steam);
    } catch (error) {
      streamDeck.logger.error(`[App] Failed to show update states: ${error}`);
    }
    this.followDownloads();
  }

  /**
   * Apps on visible keys in one of the given update states.
   */
  private visibleAppIds(...states: AppUpdateState[]): string[] {
    const appIds = new Set(this.keyApps.values());
    return [...appIds].filter((appId) => states.includes(this.shownUpdateState(appId)));
  }

  /**
   * Check whether the non-Steam games on visible keys (or just `appIds`) can still be
   * started. Resolves to whether that changed for any of them.
   */
  private async checkShortcuts(steam: Steam, appIds = new Set(this.keyApps.values())): Promise<boolean> {
    let changed = false;
    for (const appId of appIds) {
      if (!isShortcutId(appId)) continue;

      const playable = await steam.isShortcutPlayable(appId);
      if (playable === !this.unplayableShortcuts.has(appId)) continue;

      changed = true;
      if (playable) this.unplayableShortcuts.delete(appId);
      else this.unplayableShortcuts.add(appId);
    }
    return changed;
  }

  /**
   * Read how far the downloads of the apps on visible keys are.
   */
  private async readDownloadProgress(steam: Steam): Promise<void> {
    for (const appId of this.visibleAppIds("updating", "paused")) {
      const progress = await steam.getDownloadProgress(appId, this.depotChunks);
      // Steam drops its download state once everything is downloaded and it puts
      // the files in place; the key keeps what it showed last.
      if (progress !== null) this.downloadProgress.set(appId, progress);
    }
  }

  /**
   * While an app on a visible key is being updated, animate its key and keep
   * reading how far the download is.
   */
  private followDownloads(): void {
    if (this.visibleAppIds("updating").length === 0) {
      if (this.downloadTimer) {
        clearInterval(this.downloadTimer);
        this.downloadTimer = null;
      }
      return;
    }
    if (this.downloadTimer) return;

    let busy = false;
    let frame = 0;
    this.downloadTimer = setInterval(async () => {
      // A key that is slow to take an image skips a frame instead of queueing them up.
      if (busy) return;
      busy = true;
      try {
        const steam = await tryGetSteam();
        if (!steam) return;

        if (frame++ % DOWNLOAD_PROGRESS_EVERY_FRAMES === 0) {
          await this.readDownloadProgress(steam);
        }
        this.wavePhase = (this.wavePhase + 1) % WAVE_FRAMES;

        const updating = this.visibleAppIds("updating");
        if (updating.length === 0) {
          this.followDownloads(); // stops the timer
          return;
        }

        await Promise.all(
          [...this.actions].map(async (action) => {
            const appId = this.keyApps.get(action.id);
            if (action.isKey() && appId && updating.includes(appId)) {
              await this.showIcon(action, steam, appId);
            }
          }),
        );
      } catch (error) {
        streamDeck.logger.error(`[App] Failed to animate a download: ${error}`);
      } finally {
        busy = false;
      }
    }, DOWNLOAD_FRAME_INTERVAL_MS);
  }

  private clearLaunching(): void {
    if (this.launchingTimer) {
      clearTimeout(this.launchingTimer);
      this.launchingTimer = null;
    }
    this.launchingAppId = null;
  }

  /**
   * Show an app as running right after its key was pressed. Steam confirms it a
   * few seconds later; if it never does (launch cancelled, ...), the keys go back.
   */
  private async markLaunching(steam: Steam, appId: string): Promise<void> {
    // Steam is already running an app; it decides what happens, not the key.
    if (this.runningAppId !== "0") return;

    this.clearLaunching();
    this.launchingAppId = appId;
    this.launchingTimer = setTimeout(() => {
      this.clearLaunching();
      this.showIcons(steam).catch((error) => {
        streamDeck.logger.error(`[App] Failed to refresh icons: ${error}`);
      });
    }, LAUNCH_CONFIRM_TIMEOUT_MS);

    await this.showIcons(steam);
  }

  private async showIcon(action: KeyAction<Settings>, steam: Steam, appId: string): Promise<void> {
    const image = await this.buildIcon(steam, appId, action.id);
    if (!image || this.shownImages.get(action.id) === image) return;

    this.shownImages.set(action.id, image);
    await action.setImage(image);
  }

  private async showIcons(steam: Steam): Promise<void> {
    await Promise.all(
      [...this.actions].map(async (action) => {
        if (!action.isKey()) return;

        try {
          const settings = await action.getSettings();
          if (!settings.id) return;

          await this.showIcon(action, steam, settings.id);
        } catch (error) {
          streamDeck.logger.error(`[App] Failed to refresh icon: ${error}`);
        }
      }),
    );
  }

  /**
   * Steam reported apps starting or stopping.
   */
  async appsChanged(stoppedAppIds: string[]): Promise<void> {
    // The app launched from a key is already gone again (crashed, closed at once):
    // do not keep showing it as running until the timeout.
    const launchEnded = this.launchingAppId !== null && stoppedAppIds.includes(this.launchingAppId);
    if (launchEnded) {
      this.clearLaunching();
    }

    await this.checkRunningApp(launchEnded);
  }

  /**
   * Read which app Steam is running now and update the keys if that changed
   * (or anyway, when `force` is set).
   */
  async checkRunningApp(force = false): Promise<void> {
    // Nothing to check while Steam is off; launch/terminate events handle that.
    if (!getSteamRunning() || [...this.actions].length === 0) return;

    try {
      const steam = await tryGetSteam();
      if (!steam) return;

      const runningAppId = await steam.getRunningAppId();
      if (runningAppId === this.runningAppId && !force) return;

      this.runningAppId = runningAppId;
      if (runningAppId !== "0") {
        this.clearLaunching(); // Steam has the final word from here on
      }
      await this.showIcons(steam);
    } catch (error) {
      streamDeck.logger.error(`[App] Failed to check the running app: ${error}`);
    }
  }

  private startPolling(): void {
    if (this.pollTimer) return;

    this.pollTimer = setInterval(async () => {
      if (this.polling) return;
      this.polling = true;
      try {
        await this.checkRunningApp();
        // A non-Steam game is removed outside Steam's logs (its own uninstaller, ...).
        const steam = await tryGetSteam();
        if (steam && (await this.checkShortcuts(steam))) await this.showIcons(steam);
      } catch (error) {
        streamDeck.logger.error(`[App] Failed to check non-Steam games: ${error}`);
      } finally {
        this.polling = false;
      }
    }, FALLBACK_POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  override async onWillAppear(ev: WillAppearEvent<Settings>): Promise<void> {
    if (!ev.action.isKey()) return;

    this.startPolling();

    // A key that (re)appears shows the manifest image, whatever was sent before.
    this.shownImages.delete(ev.action.id);

    const payload = ev.payload.settings;
    const upgraded = upgradeSettings(payload);
    if (upgraded) await ev.action.setSettings(upgraded);

    if (!payload.id) return;
    this.keyApps.set(ev.action.id, payload.id);

    try {
      const steam = await tryGetSteam();
      if (!steam) return;

      await this.checkShortcuts(steam, new Set([payload.id]));
      await this.readDownloadProgress(steam);
      await this.showIcon(ev.action, steam, payload.id);
      this.followDownloads();
    } catch (error) {
      streamDeck.logger.error(`[App] Failed to restore app icon: ${error}`);
    }
  }

  override onWillDisappear(ev: WillDisappearEvent<Settings>): void {
    this.pressed.delete(ev.action.id);
    clearTimeout(this.presses.get(ev.action.id));
    this.presses.delete(ev.action.id);
    this.endHold(ev.action.id);
    this.shownImages.delete(ev.action.id);
    this.keyApps.delete(ev.action.id);
    this.followDownloads();

    const remaining = [...this.actions].filter((action) => action.isKey() && action.id !== ev.action.id);
    if (remaining.length === 0) {
      this.stopPolling();
    }
  }

  override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<Settings>): Promise<void> {
    const payload = ev.payload.settings;
    if (!payload.id || !ev.action.isKey()) return;
    this.keyApps.set(ev.action.id, payload.id);

    try {
      const steam = await tryGetSteam();
      if (!steam) return;

      // Look up and store the game name when ID changes
      const steamApp = steam.getAppById(payload.id);
      if (steamApp && payload.name !== steamApp.name) {
        await ev.action.setSettings({ ...payload, name: steamApp.name });
      }

      await this.checkShortcuts(steam, new Set([payload.id]));
      await this.readDownloadProgress(steam);
      await this.showIcon(ev.action, steam, payload.id);
      this.followDownloads();
    } catch (error) {
      streamDeck.logger.error(`[App] Failed to apply settings: ${error}`);
    }
  }

  /**
   * Update all visible keys to reflect which app, if any, Steam is running.
   */
  async refresh(steamRunning: boolean): Promise<void> {
    if ([...this.actions].length === 0) return;

    const steam = await tryGetSteam();
    if (!steam) return;

    // Nothing can be running while Steam is off; the registry may hold a stale ID.
    this.runningAppId = steamRunning ? await steam.getRunningAppId() : "0";
    if (this.runningAppId !== "0" || !steamRunning) {
      this.clearLaunching();
    }

    const { states, depotChunks } = await steam.getUpdateStates();
    this.updateStates = states;
    this.updateStatesRead = true;
    this.depotChunks = depotChunks;
    await this.checkShortcuts(steam);
    this.downloadProgress.clear();
    await this.readDownloadProgress(steam);
    this.followDownloads();

    await this.showIcons(steam);
  }

  override async onSendToPlugin(ev: SendToPluginEvent<JsonValue, Settings>): Promise<void> {
    // Handle datasource requests
    if (ev.payload instanceof Object && "event" in ev.payload && ev.payload.event === "steamUsers") {
      // Always answer, otherwise the property inspector stays on "Loading..."
      const steam = await tryGetSteam();
      const items: DataSourceResult = [
        { value: CURRENT_ACCOUNT, label: "Active account" },
        ...(steam?.getLoggedInUsers() ?? []).map((user) => ({
          value: user.accountName,
          label: user.personaName || user.accountName,
        })),
      ];

      await streamDeck.ui.sendToPropertyInspector({
        event: "steamUsers",
        items,
      } satisfies DataSourcePayload);
      return;
    }

    if (ev.payload instanceof Object && "event" in ev.payload && ev.payload.event === "installedApps") {
      // Reload so newly installed apps / new accounts show up.
      // Always answer, otherwise the property inspector stays on "Loading..."
      const steam = await reloadSteam();
      const byName = (a: { label: string }, b: { label: string }) => a.label.localeCompare(b.label);
      const apps = (steam?.getInstalledApps() ?? []).map((app) => ({ value: String(app.id), label: app.name }));
      const shortcuts = (steam?.getShortcuts() ?? []).map((s) => ({ value: s.gameId, label: s.name }));
      const items: DataSourceResult =
        shortcuts.length === 0
          ? apps.sort(byName)
          : [
              { label: "Steam", children: apps.sort(byName) },
              { label: "Non-Steam games", children: shortcuts.sort(byName) },
            ];

      await streamDeck.ui.sendToPropertyInspector({
        event: "installedApps",
        items,
      } satisfies DataSourcePayload);
    }
  }

  override async onKeyDown(ev: KeyDownEvent<Settings>): Promise<void> {
    const { settings } = ev.payload;
    if (!settings.id) {
      streamDeck.logger.warn(`[App] No app selected`);
      await ev.action.showAlert();
      return;
    }

    const earlierPress = this.presses.get(ev.action.id);
    if (earlierPress) {
      clearTimeout(earlierPress);
      this.presses.delete(ev.action.id);
      await this.run(ev.action, settings, "doublePress");
      return;
    }

    const hold = actionOf(settings, "hold");
    // There is nothing to close unless the app is running.
    const canHold = hold === "close" ? this.runningAppId === settings.id : hold !== "none";
    if (ev.payload.isInMultiAction || (!canHold && actionOf(settings, "doublePress") === "none")) {
      await this.run(ev.action, settings, "press"); // it can only be a press: no need to wait
      return;
    }

    this.pressed.add(ev.action.id);
    if (canHold) this.startHold(ev.action, settings, hold === "close");
  }

  override async onKeyUp(ev: KeyUpEvent<Settings>): Promise<void> {
    const { id } = ev.action;
    const { settings } = ev.payload;
    if (!this.pressed.delete(id)) return; // already dealt with

    const ringShown = this.holds.get(id)?.progress !== undefined;
    this.endHold(id);
    if (ringShown) {
      await this.redraw(ev.action, settings); // let go of too early: the app stays open
      return;
    }

    if (actionOf(settings, "doublePress") === "none") {
      await this.run(ev.action, settings, "press");
      return;
    }

    const timer = setTimeout(() => {
      this.presses.delete(id);
      void this.run(ev.action, settings, "press");
    }, DOUBLE_PRESS_MS);
    this.presses.set(id, timer);
  }

  /**
   * A key went down: do its hold action if it stays down long enough.
   */
  private startHold(key: KeyAction<Settings>, settings: Settings, withRing: boolean): void {
    this.endHold(key.id);

    const start = Date.now();
    const duration = withRing ? HOLD_TO_CLOSE_MS : HOLD_MS;
    const timer = setInterval(async () => {
      const held = Date.now() - start;
      if (held >= duration) {
        this.endHold(key.id);
        this.pressed.delete(key.id);
        await this.run(key, settings, "hold");
        if (withRing) await this.redraw(key, settings);
      } else if (withRing && held >= HOLD_RING_DELAY_MS) {
        hold.progress = held / duration;
        await this.redraw(key, settings);
      }
    }, HOLD_FRAME_INTERVAL_MS);
    const hold: { timer: NodeJS.Timeout; progress?: number } = { timer };
    this.holds.set(key.id, hold);
  }

  private endHold(actionId: string): void {
    clearInterval(this.holds.get(actionId)?.timer);
    this.holds.delete(actionId);
  }

  private async redraw(key: KeyAction<Settings>, settings: Settings): Promise<void> {
    try {
      const steam = await tryGetSteam();
      if (steam) await this.showIcon(key, steam, settings.id);
    } catch (error) {
      streamDeck.logger.error(`[App] Failed to redraw a key: ${error}`);
    }
  }

  private async run(key: KeyAction<Settings>, settings: Settings, gesture: Gesture): Promise<void> {
    const actionMode = actionOf(settings, gesture);
    if (actionMode === "none") return;

    streamDeck.logger.info(`[App] ${gesture}: '${actionMode}' on app: ${settings.name} (${settings.id})`);
    try {
      const steam = await getSteam();
      if (actionMode === "launch" && this.isUninstalled(settings.id)) {
        // Steam installs its own apps; a non-Steam game has to be installed again by hand.
        if (isShortcutId(settings.id)) throw new Error("The game cannot be started any more");
        await steam.installApp(settings.id);
        return;
      }
      await this.perform(steam, settings.id, actionMode, settings[gesture]);
    } catch (error) {
      streamDeck.logger.error(`[App] Action '${actionMode}' failed: ${error}`);
      await key.showAlert();
    }
  }

  private async perform(
    steam: Steam,
    appId: string,
    actionMode: ActionMode,
    { params, accountName }: GestureSettings = {},
  ): Promise<void> {
    switch (actionMode) {
      case "launch":
        // Mark first: the key should react before Steam does.
        await this.markLaunching(steam, appId);
        try {
          await steam.launchApp(appId, params, accountName === CURRENT_ACCOUNT ? undefined : accountName || undefined);
        } catch (error) {
          this.clearLaunching();
          await this.showIcons(steam);
          throw error;
        }
        break;
      case "close":
        if (!(await steam.closeApp(appId))) throw new Error("The app is not running or cannot be closed");
        break;
      case "news":
        await steam.openAppNews(appId);
        break;
      case "properties":
        await steam.openAppProperties(appId);
        break;
      case "store":
        await steam.openAppStore(appId);
        break;
      case "community":
        await steam.openAppCommunity(appId);
        break;
      case "validate":
        await steam.validateApp(appId);
        break;
    }
  }
}
