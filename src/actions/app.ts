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

export type ActionMode = "launch" | "close" | "news" | "properties" | "store" | "community" | "validate";

export type AppSettings = {
  name: string;
  id: string;
  params?: string;
  actionMode?: ActionMode;
  /** Account to launch the app as; missing or `CURRENT_ACCOUNT` = whoever is signed in. */
  accountName?: string;
};

type Settings = AppSettings;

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

// Holding the key of the running app this long closes it. The ring that shows it
// only appears after a moment, so a normal press does not flash it.
export const HOLD_TO_CLOSE_MS = 2000;
export const HOLD_RING_DELAY_MS = 300;
const HOLD_FRAME_INTERVAL_MS = 100;

/**
 * Launch an installed Steam app, or open one of its Steam pages. Holding the key of
 * the app Steam is running closes it.
 *
 * Icons are in colour. While Steam runs an app, only that app keeps its colour
 * and the others are grayed out. An app that needs an update, is being updated
 * or has its update paused shows it: a badge while it waits, and while it downloads
 * a gray icon that fills up with its colours.
 */
@action({ UUID: "com.humhunch.superior-steam.run-app" })
export class App extends SingletonAction<Settings> {
  private pollTimer: NodeJS.Timeout | null = null;
  private polling = false;
  protected runningAppId = 0;

  // App launched from a key that Steam has not reported as running yet. Steam takes
  // a few seconds to start a game, and the key should not wait for that.
  private launchingAppId: string | null = null;
  private launchingTimer: NodeJS.Timeout | null = null;

  // What Steam is doing about each app's update, and how far its download is (0 to 1).
  private updateStates = new Map<string, AppUpdateState>();
  private downloadProgress = new Map<string, number>();
  // Chunks per depot, as Steam logged them; needed to turn its download state into progress.
  private depotChunks = new Map<string, number>();
  private downloadTimer: NodeJS.Timeout | null = null;
  private wavePhase = 0;

  /** Keys that are down right now. */
  protected pressed = new Set<string>();

  /** Keys of the running app being held down to close it (action ID -> hold). */
  protected holds = new Map<string, { timer: NodeJS.Timeout; progress?: number }>();

  /** App shown on each visible key (action ID -> app ID). */
  private keyApps = new Map<string, string>();

  /** Last image sent to each key, so an unchanged icon is not sent (and redrawn) again. */
  private shownImages = new Map<string, string>();

  /**
   * The app to keep in colour: the one Steam runs, else the one being launched.
   */
  private get activeAppId(): string | null {
    if (this.runningAppId !== 0) return String(this.runningAppId);
    return this.launchingAppId;
  }

  private async buildIcon(steam: Steam, appId: string, actionId: string): Promise<string | null> {
    const iconBase64 = await steam.getAppIconBase64(appId);
    if (!iconBase64) return null;

    const activeAppId = this.activeAppId;
    const grayscale = activeAppId !== null && activeAppId !== appId;
    const updateState = this.shownUpdateState(appId);
    const holdProgress = this.holds.get(actionId)?.progress;
    if (!grayscale && updateState === "none" && holdProgress === undefined) return iconBase64;

    return compositeAppIcon(iconBase64, {
      grayscale,
      updateState,
      progress: this.downloadProgress.get(appId),
      wavePhase: this.wavePhase / WAVE_FRAMES,
      holdProgress,
    });
  }

  /**
   * The update state to draw on an app's key. Nothing is downloaded while Steam is off.
   */
  private shownUpdateState(appId: string): AppUpdateState {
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
      if (state === "none" || state === "pending") {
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
    if (this.runningAppId !== 0) return;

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

  protected async showIcon(action: KeyAction<Settings>, steam: Steam, appId: string): Promise<void> {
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
      if (runningAppId !== 0) {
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
    if (!payload.id) return;
    this.keyApps.set(ev.action.id, payload.id);

    try {
      const steam = await tryGetSteam();
      if (!steam) return;

      await this.readDownloadProgress(steam);
      await this.showIcon(ev.action, steam, payload.id);
      this.followDownloads();
    } catch (error) {
      streamDeck.logger.error(`[App] Failed to restore app icon: ${error}`);
    }
  }

  override onWillDisappear(ev: WillDisappearEvent<Settings>): void {
    this.pressed.delete(ev.action.id);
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
    this.runningAppId = steamRunning ? await steam.getRunningAppId() : 0;
    if (this.runningAppId !== 0 || !steamRunning) {
      this.clearLaunching();
    }

    const { states, depotChunks } = await steam.getUpdateStates();
    this.updateStates = states;
    this.depotChunks = depotChunks;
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
      const items: DataSourceResult = (steam?.getInstalledApps() ?? [])
        .map((app) => ({
          value: String(app.id),
          label: app.name,
        }))
        .sort((a, b) => a.label.localeCompare(b.label));

      await streamDeck.ui.sendToPropertyInspector({
        event: "installedApps",
        items,
      } satisfies DataSourcePayload);
    }
  }

  /**
   * The key of the running app went down: close the app if it stays down long enough.
   */
  private startHold(action: KeyAction<Settings>, steam: Steam, appId: string): void {
    this.endHold(action.id);

    const start = Date.now();
    const timer = setInterval(async () => {
      const held = Date.now() - start;
      try {
        if (held < HOLD_TO_CLOSE_MS) {
          if (held >= HOLD_RING_DELAY_MS) {
            hold.progress = held / HOLD_TO_CLOSE_MS;
            await this.showIcon(action, steam, appId);
          }
          return;
        }

        this.endHold(action.id);
        streamDeck.logger.info(`[App] Closing app ${appId}`);
        const closed = await steam.closeApp(appId);
        await this.showIcon(action, steam, appId);
        if (!closed) await action.showAlert();
      } catch (error) {
        streamDeck.logger.error(`[App] Failed to close app ${appId}: ${error}`);
      }
    }, HOLD_FRAME_INTERVAL_MS);
    const hold: { timer: NodeJS.Timeout; progress?: number } = { timer };
    this.holds.set(action.id, hold);
  }

  /**
   * Stop waiting for a key to be held long enough. Returns whether it still was.
   */
  protected endHold(actionId: string): boolean {
    const hold = this.holds.get(actionId);
    if (!hold) return false;

    clearInterval(hold.timer);
    this.holds.delete(actionId);
    return true;
  }

  override async onKeyUp(ev: KeyUpEvent<Settings>): Promise<void> {
    this.pressed.delete(ev.action.id);
    const progress = this.holds.get(ev.action.id)?.progress;
    if (!this.endHold(ev.action.id)) return;

    try {
      const steam = await getSteam();
      if (progress === undefined) {
        // A normal press: Steam decides what launching the running app does.
        await this.launch(steam, ev.payload.settings);
      } else {
        // Let go of too early: the app stays open.
        await this.showIcon(ev.action, steam, ev.payload.settings.id);
      }
    } catch (error) {
      streamDeck.logger.error(`[App] Failed to handle a released key: ${error}`);
      await ev.action.showAlert();
    }
  }

  private async launch(steam: Steam, settings: Settings): Promise<void> {
    await steam.launchApp(
      settings.id,
      settings.params,
      settings.accountName && settings.accountName !== CURRENT_ACCOUNT ? settings.accountName : undefined,
    );
  }

  override async onKeyDown(ev: KeyDownEvent<Settings>): Promise<void> {
    this.pressed.add(ev.action.id);
    const settings = ev.payload.settings;

    if (!settings.id) {
      streamDeck.logger.warn(`[App] No app selected`);
      await ev.action.showAlert();
      return;
    }

    const actionMode = settings.actionMode ?? "launch";
    streamDeck.logger.info(`[App] Action '${actionMode}' on app: ${settings.name} (${settings.id})`);

    try {
      const steam = await getSteam();

      // A key let go of while Steam was being read is a normal press, never a hold.
      const running = String(this.runningAppId) === settings.id;
      if (actionMode === "launch" && running && this.pressed.has(ev.action.id)) {
        this.startHold(ev.action, steam, settings.id); // launches or closes once it is clear which
        return;
      }

      await this.perform(steam, settings, actionMode);
    } catch (error) {
      streamDeck.logger.error(`[App] Action '${actionMode}' failed: ${error}`);
      await ev.action.showAlert();
    }
  }

  protected async perform(steam: Steam, settings: Settings, actionMode: ActionMode): Promise<void> {
    switch (actionMode) {
      case "launch":
        // Mark first: the key should react before Steam does.
        await this.markLaunching(steam, settings.id);
        try {
          await this.launch(steam, settings);
        } catch (error) {
          this.clearLaunching();
          await this.showIcons(steam);
          throw error;
        }
        break;
      case "close":
        if (!(await steam.closeApp(settings.id))) throw new Error("The app is not running or cannot be closed");
        break;
      case "news":
        await steam.openAppNews(settings.id);
        break;
      case "properties":
        await steam.openAppProperties(settings.id);
        break;
      case "store":
        await steam.openAppStore(settings.id);
        break;
      case "community":
        await steam.openAppCommunity(settings.id);
        break;
      case "validate":
        await steam.validateApp(settings.id);
        break;
    }
  }
}
