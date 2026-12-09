import streamDeck, {
  action,
  KeyAction,
  KeyDownEvent,
  KeyUpEvent,
  SingletonAction,
  WillAppearEvent,
  WillDisappearEvent,
} from "@elgato/streamdeck";

import { prepareKeyboard, pressHotkey } from "../services/keyboard";
import type { Steam } from "../services/steam";
import { getSteam, getSteamRunning, tryGetSteam } from "../services/steam-singleton";
import {
  applyRecordingEvent,
  IDLE_RECORDING,
  parseRecordingLogLine,
  readRecordingState,
  RecordingState,
} from "../services/steam-recording";

type RecordingAction = "clip" | "marker" | "instantClip" | "openRecording" | "openMedia" | "none";
type Gesture = "press" | "doublePress" | "hold";

type Settings = { [gesture in Gesture]?: { action?: RecordingAction } };

// Keep in step with the defaults in ui/recording.html.
const DEFAULT_ACTIONS: Record<Gesture, RecordingAction> = {
  press: "clip",
  doublePress: "marker",
  hold: "openRecording",
};

const DOUBLE_PRESS_MS = 300;
const HOLD_MS = 500;

// How long a key confirms a saved clip or an added marker.
const SAVED_FLASH_MS = 2500;
const MARKER_FLASH_MS = 1200;

type View =
  | { type: "idle" | "disabled" | "ready" | "buffer" | "saving" | "saved" | "marker" }
  | { type: "recording"; seconds: number };

const GRAY = "#6b6b6b";
const RED = "#e53935";
const GREEN = "#43a047";

function svg(body: string): string {
  const image = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 72 72">${body}</svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(image).toString("base64")}`;
}

function label(text: string): string {
  return `<text x="36" y="66" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="13" font-weight="600" fill="white">${text}</text>`;
}

function record(ring: string, dot: string, dotRadius: number, cy: number): string {
  return (
    `<circle cx="36" cy="${cy}" r="18" fill="none" stroke="${ring}" stroke-width="4"/>` +
    `<circle cx="36" cy="${cy}" r="${dotRadius}" fill="${dot}"/>`
  );
}

function formatDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * The image of a key showing the given view.
 */
export function recordingImage(view: View): string {
  switch (view.type) {
    case "idle":
      return svg(record(GRAY, GRAY, 8, 36));
    case "disabled":
      return svg(
        record(GRAY, GRAY, 8, 36) + `<path d="M20 52L52 20" stroke="${GRAY}" stroke-width="4" stroke-linecap="round"/>`,
      );
    case "ready":
      return svg(record("white", GRAY, 8, 36));
    case "buffer":
      return svg(record("white", RED, 8, 36));
    case "recording":
      return svg(record(RED, RED, 11, 29) + label(formatDuration(view.seconds)));
    case "saving":
      return svg(record("white", RED, 8, 29) + label("Saving"));
    case "saved":
      return svg(
        `<circle cx="36" cy="29" r="18" fill="none" stroke="${GREEN}" stroke-width="4"/>` +
          `<path d="M27 29l6 6 12-12" fill="none" stroke="${GREEN}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>` +
          label("Saved"),
      );
    case "marker":
      return svg(
        `<path d="M28 46V13M28 14h18l-4 7 4 7H28" fill="none" stroke="white" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>` +
          label("Marker"),
      );
  }
}

/**
 * Steam's game recording: save a clip of the game being played, mark a moment on its
 * timeline, or open what Steam recorded. A press, a double press and holding the key
 * each have their own action.
 *
 * Steam offers no way to do this from outside but its hotkeys, so the key presses them
 * (as set in Steam); they reach the game when it is the window in front. The key shows
 * whether Steam records, from what Steam logs.
 */
@action({ UUID: "com.humhunch.superior-steam.recording" })
export class Recording extends SingletonAction<Settings> {
  private state: RecordingState = IDLE_RECORDING;
  /** The last game Steam recorded, for "open the recording" once it has stopped. */
  private lastGameId: string | null = null;

  /**
   * When the clip this key started began. Steam logs nothing when a clip starts (only
   * when it is saved), so the key keeps track of the clips it started itself.
   */
  private clipSince: Date | null = null;
  private flash: { type: "saved" | "marker"; until: number } | null = null;
  private timer: NodeJS.Timeout | null = null;

  private pressed = new Set<string>();
  private presses = new Map<string, NodeJS.Timeout>();
  private holds = new Map<string, NodeJS.Timeout>();

  /** Last image sent to each key. */
  private shown = new Map<string, string>();

  private get keys(): KeyAction<Settings>[] {
    return [...this.actions].filter((a): a is KeyAction<Settings> => a.isKey());
  }

  private view(): View {
    if (this.flash && Date.now() < this.flash.until) return { type: this.flash.type };

    const { state } = this;
    if (!getSteamRunning() || state.gameId === null) return { type: "idle" };
    if (state.disabledGameId === state.gameId) return { type: "disabled" };
    if (state.savingClip) return { type: "saving" };

    const since = state.manualSince ?? this.clipSince;
    if (since) return { type: "recording", seconds: Math.max(0, Math.floor((Date.now() - since.getTime()) / 1000)) };
    return { type: state.background ? "buffer" : "ready" };
  }

  private async show(): Promise<void> {
    const view = this.view();
    const image = recordingImage(view);
    await Promise.all(
      this.keys.map(async (key) => {
        if (this.shown.get(key.id) === image) return;
        this.shown.set(key.id, image);
        await key.setImage(image);
      }),
    );

    // Keep the clock running while it is shown, and take a flash down once it is over.
    const ticking = view.type === "recording" || this.flash !== null;
    if (ticking && !this.timer) {
      this.timer = setInterval(() => {
        if (this.flash && Date.now() >= this.flash.until) this.flash = null;
        void this.showSafely();
      }, 250);
    } else if (!ticking && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async showSafely(): Promise<void> {
    try {
      await this.show();
    } catch (error) {
      streamDeck.logger.error(`[Recording] Failed to update keys: ${error}`);
    }
  }

  private setFlash(type: "saved" | "marker", ms: number): void {
    this.flash = { type, until: Date.now() + ms };
  }

  /**
   * Steam wrote lines to its streaming log.
   */
  async logged(lines: string[]): Promise<void> {
    let changed = false;
    for (const line of lines) {
      const event = parseRecordingLogLine(line);
      if (!event) continue;

      changed = true;
      this.state = applyRecordingEvent(this.state, event);
      if (this.state.gameId) this.lastGameId = this.state.gameId;

      if (event.type === "clipSaving" || (event.type === "session" && event.gameId === null)) this.clipSince = null;
      if (event.type === "clipSaved") this.setFlash("saved", SAVED_FLASH_MS);
    }
    if (changed && this.keys.length > 0) await this.showSafely();
  }

  /**
   * Read the recording state again (Steam started or stopped, the plugin started).
   */
  async refresh(steamRunning: boolean): Promise<void> {
    const steam = steamRunning ? await tryGetSteam() : null;
    this.state = steam ? await readRecordingState(steam.getStreamingLogPath()) : IDLE_RECORDING;
    if (this.state.gameId) this.lastGameId = this.state.gameId;
    if (!this.state.gameId) this.clipSince = null;
    await this.showSafely();
  }

  override async onWillAppear(ev: WillAppearEvent<Settings>): Promise<void> {
    if (!ev.action.isKey()) return;
    // Pressing the first hotkey would otherwise wait for the helper to start.
    prepareKeyboard();
    this.shown.delete(ev.action.id);
    await this.showSafely();
  }

  override onWillDisappear(ev: WillDisappearEvent<Settings>): void {
    this.pressed.delete(ev.action.id);
    clearTimeout(this.presses.get(ev.action.id));
    this.presses.delete(ev.action.id);
    clearTimeout(this.holds.get(ev.action.id));
    this.holds.delete(ev.action.id);
    this.shown.delete(ev.action.id);
  }

  override async onKeyDown(ev: KeyDownEvent<Settings>): Promise<void> {
    const { id } = ev.action;
    const settings = ev.payload.settings;

    const earlierPress = this.presses.get(id);
    if (earlierPress) {
      clearTimeout(earlierPress);
      this.presses.delete(id);
      await this.run(ev.action, settings, "doublePress");
      return;
    }

    const canHold = actionOf(settings, "hold") !== "none";
    if (ev.payload.isInMultiAction || (!canHold && actionOf(settings, "doublePress") === "none")) {
      await this.run(ev.action, settings, "press");
      return;
    }

    this.pressed.add(id);
    if (canHold) {
      this.holds.set(
        id,
        setTimeout(() => {
          this.holds.delete(id);
          this.pressed.delete(id);
          void this.run(ev.action, settings, "hold");
        }, HOLD_MS),
      );
    }
  }

  override async onKeyUp(ev: KeyUpEvent<Settings>): Promise<void> {
    const { id } = ev.action;
    const settings = ev.payload.settings;
    if (!this.pressed.delete(id)) return; // already held

    clearTimeout(this.holds.get(id));
    this.holds.delete(id);

    if (actionOf(settings, "doublePress") === "none") {
      await this.run(ev.action, settings, "press");
      return;
    }
    this.presses.set(
      id,
      setTimeout(() => {
        this.presses.delete(id);
        void this.run(ev.action, settings, "press");
      }, DOUBLE_PRESS_MS),
    );
  }

  private async run(key: KeyAction<Settings>, settings: Settings, gesture: Gesture): Promise<void> {
    const recordingAction = actionOf(settings, gesture);
    if (recordingAction === "none") return;

    streamDeck.logger.info(`[Recording] ${gesture}: '${recordingAction}'`);
    try {
      await this.perform(await getSteam(), recordingAction);
    } catch (error) {
      streamDeck.logger.error(`[Recording] Action '${recordingAction}' failed: ${error}`);
      await key.showAlert();
    }
    await this.showSafely();
  }

  /**
   * The game whose recording a hotkey would act on; rejects when there is none.
   */
  private async recordedGame(steam: Steam): Promise<string> {
    const gameId = this.state.gameId ?? (await steam.getRunningAppId());
    if (gameId === "0") throw new Error("No game is being played");
    if (this.state.disabledGameId === gameId) throw new Error("Recording is turned off for this game in Steam");
    return gameId;
  }

  private async perform(steam: Steam, recordingAction: RecordingAction): Promise<void> {
    switch (recordingAction) {
      case "clip": {
        await this.recordedGame(steam);
        const { toggle } = await steam.getRecordingHotkeys();
        if (!toggle) throw new Error("Steam has no hotkey to start and stop recording");
        await pressHotkey(toggle);

        // Recording in the background, the hotkey starts a clip and saves it on the next
        // press. (Recording by hand, Steam logs the recording itself.)
        if (this.state.background && !this.state.manualSince) {
          this.clipSince = this.clipSince ? null : new Date();
        }
        break;
      }
      case "marker": {
        await this.recordedGame(steam);
        const { marker } = await steam.getRecordingHotkeys();
        if (!marker) throw new Error("Steam has no hotkey to add a timeline marker");
        await pressHotkey(marker);
        // Steam does not log markers; the key confirms it pressed the hotkey.
        this.setFlash("marker", MARKER_FLASH_MS);
        break;
      }
      case "instantClip": {
        await this.recordedGame(steam);
        const { instantClip } = await steam.getRecordingHotkeys();
        if (!instantClip) throw new Error("Set a hotkey for instant clips in Steam's Game Recording settings first");
        await pressHotkey(instantClip);
        break;
      }
      case "openRecording": {
        const running = await steam.getRunningAppId();
        const gameId = this.state.gameId ?? (running !== "0" ? running : this.lastGameId);
        await (gameId ? steam.openRecording(gameId) : steam.openMedia());
        break;
      }
      case "openMedia":
        await steam.openMedia();
        break;
    }
  }
}

function actionOf(settings: Settings, gesture: Gesture): RecordingAction {
  return settings[gesture]?.action ?? DEFAULT_ACTIONS[gesture];
}
