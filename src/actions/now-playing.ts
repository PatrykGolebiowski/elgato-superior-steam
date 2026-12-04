import streamDeck, { action, SingletonAction, WillAppearEvent, WillDisappearEvent } from "@elgato/streamdeck";

import { InfobarState, InfobarView, infobarView } from "../services/infobar";
import type { Steam } from "../services/steam";
import { readLastPlayed, readSessionStart } from "../services/steam-play";
import { getSteamRunning, reloadSteam, tryGetSteam } from "../services/steam-singleton";

// How often the clock, the session time and the download progress are looked at.
const TICK_INTERVAL_MS = 1000;

/**
 * Shows on the Infobar of a Stream Deck Neo what Steam is doing: the game being
 * played and for how long, else the download in progress, else a clock and the
 * game played last. The Infobar takes no input.
 */
@action({ UUID: "com.humhunch.superior-steam.now-playing" })
export class NowPlaying extends SingletonAction {
  private state: InfobarState = { type: "idle", lastPlayed: null };
  private depotChunks: ReadonlyMap<string, number> = new Map();
  private lastPlayedId: string | null = null;

  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private updates: Promise<void> = Promise.resolve();

  /** What each Infobar shows (action ID -> view), so only changes are sent. */
  private shown = new Map<string, InfobarView>();
  /** Apps the library was already read again for. */
  private lookedUp = new Set<string>();

  /**
   * Steam reported something: find out what it is doing now. One at a time, so
   * that an older answer never replaces a newer one.
   */
  update(): Promise<void> {
    this.updates = this.updates.then(async () => {
      if ([...this.actions].length === 0) return;

      try {
        this.state = await this.readState();
        await this.show();
      } catch (error) {
        streamDeck.logger.error(`[NowPlaying] Failed to update: ${error}`);
      }
    });
    return this.updates;
  }

  private async readState(): Promise<InfobarState> {
    const steam = getSteamRunning() ? await tryGetSteam() : null;
    if (!steam) return { type: "idle", lastPlayed: null };

    const runningAppId = String(await steam.getRunningAppId());
    if (runningAppId !== "0") {
      this.lastPlayedId = runningAppId;
      const before = this.state.type === "playing" && this.state.appId === runningAppId ? this.state.since : null;
      return {
        type: "playing",
        appId: runningAppId,
        name: (await this.appName(steam, runningAppId)) ?? "Now playing",
        icon: await steam.getAppIconBase64(runningAppId),
        since: (await readSessionStart(steam.getProcessLogPath(), runningAppId)) ?? before ?? new Date(),
      };
    }

    const { states, depotChunks } = await steam.getUpdateStates();
    this.depotChunks = depotChunks;
    for (const [appId, updateState] of states) {
      if (updateState !== "updating") continue;

      // Steam also updates things that are no apps to the user.
      const name = await this.appName(steam, appId);
      if (name === null) continue;

      const before = this.state.type === "downloading" && this.state.appId === appId ? this.state.progress : null;
      return {
        type: "downloading",
        appId,
        name,
        icon: await steam.getAppIconBase64(appId),
        progress: (await steam.getDownloadProgress(appId, depotChunks)) ?? before,
      };
    }

    this.lastPlayedId ??= await readLastPlayed(
      steam.getProcessLogPath(),
      new Set(steam.getInstalledApps().map((app) => String(app.id))),
    );
    return { type: "idle", lastPlayed: this.lastPlayedId && (await this.appName(steam, this.lastPlayedId)) };
  }

  /**
   * The app's name. An unknown app may have been installed since the library was
   * read, so it is read again, once per app.
   */
  private async appName(steam: Steam, appId: string): Promise<string | null> {
    const known = steam.getAppById(appId);
    if (known || this.lookedUp.has(appId)) return known?.name ?? null;

    this.lookedUp.add(appId);
    return (await reloadSteam())?.getAppById(appId)?.name ?? null;
  }

  private async tick(): Promise<void> {
    const state = this.state;
    if (state.type === "downloading") {
      const steam = await tryGetSteam();
      // Steam drops its download state while it puts the files in place; keep the last progress.
      state.progress = (await steam?.getDownloadProgress(state.appId, this.depotChunks)) ?? state.progress;
    }
    await this.show();
  }

  private async show(): Promise<void> {
    const view = infobarView(this.state, new Date());

    await Promise.all(
      [...this.actions].map(async (action) => {
        if (!action.isNeoInfobar()) return;

        const before = this.shown.get(action.id);
        this.shown.set(action.id, view);

        if (before?.layout !== view.layout) {
          // Sent in this order; the values belong to the new layout.
          await Promise.all([action.setFeedbackLayout(view.layout), action.setFeedback(view.feedback)]);
          return;
        }

        const changes = Object.entries(view.feedback).filter(([key, value]) => before.feedback[key] !== value);
        if (changes.length > 0) await action.setFeedback(Object.fromEntries(changes));
      }),
    );
  }

  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    // An Infobar that (re)appears has no layout, whatever was sent before.
    this.shown.delete(ev.action.id);

    this.timer ??= setInterval(() => {
      if (this.ticking) return;
      this.ticking = true;
      this.tick()
        .catch((error) => streamDeck.logger.error(`[NowPlaying] Failed to refresh: ${error}`))
        .finally(() => (this.ticking = false));
    }, TICK_INTERVAL_MS);

    await this.update();
  }

  override onWillDisappear(ev: WillDisappearEvent): void {
    this.shown.delete(ev.action.id);

    if (this.timer && [...this.actions].every((action) => action.id === ev.action.id)) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
