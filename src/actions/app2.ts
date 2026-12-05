import streamDeck, { action, KeyAction, KeyDownEvent, KeyUpEvent, WillDisappearEvent } from "@elgato/streamdeck";

import { getSteam, tryGetSteam } from "../services/steam-singleton";
import { ActionMode, App, AppSettings, HOLD_RING_DELAY_MS, HOLD_TO_CLOSE_MS } from "./app";

type Gesture = "press" | "doublePress" | "hold";
type GestureAction = ActionMode | "none";

type Settings = AppSettings & {
  [gesture in Gesture]?: { action?: GestureAction; params?: string; accountName?: string };
};

// Keep in step with the defaults in ui/app2.html.
const DEFAULT_ACTIONS: Record<Gesture, GestureAction> = { press: "launch", doublePress: "none", hold: "close" };

// A second press within this time makes it a double press.
const DOUBLE_PRESS_MS = 300;
// How long a key is held for anything but closing the app, which takes longer and shows a ring.
const HOLD_MS = 500;
const HOLD_FRAME_INTERVAL_MS = 100;

function actionOf(settings: Settings, gesture: Gesture): GestureAction {
  return settings[gesture]?.action ?? DEFAULT_ACTIONS[gesture];
}

/**
 * An experiment: the App action with its own actions for a press, a double press and
 * holding the key.
 */
@action({ UUID: "com.humhunch.superior-steam.run-app-2" })
export class App2 extends App {
  /** Presses that may still become a double press (action ID -> timer). */
  private presses = new Map<string, NodeJS.Timeout>();

  override async onKeyDown(ev: KeyDownEvent<Settings>): Promise<void> {
    const { settings } = ev.payload;
    if (!settings.id) {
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
    const canHold = hold === "close" ? String(this.runningAppId) === settings.id : hold !== "none";
    if (ev.payload.isInMultiAction || (!canHold && actionOf(settings, "doublePress") === "none")) {
      await this.run(ev.action, settings, "press"); // it can only be a press: no need to wait
      return;
    }

    this.pressed.add(ev.action.id);
    if (canHold) this.waitForHold(ev.action, settings, hold === "close");
  }

  override async onKeyUp(ev: KeyUpEvent<Settings>): Promise<void> {
    const { id } = ev.action;
    if (!this.pressed.delete(id)) return; // already dealt with

    const ringShown = this.holds.get(id)?.progress !== undefined;
    this.endHold(id);
    if (ringShown) {
      await this.redraw(ev.action, ev.payload.settings); // let go of too early
      return;
    }

    if (actionOf(ev.payload.settings, "doublePress") === "none") {
      await this.run(ev.action, ev.payload.settings, "press");
      return;
    }

    const timer = setTimeout(() => {
      this.presses.delete(id);
      void this.run(ev.action, ev.payload.settings, "press");
    }, DOUBLE_PRESS_MS);
    this.presses.set(id, timer);
  }

  override onWillDisappear(ev: WillDisappearEvent<Settings>): void {
    clearTimeout(this.presses.get(ev.action.id));
    this.presses.delete(ev.action.id);
    super.onWillDisappear(ev);
  }

  private waitForHold(key: KeyAction<Settings>, settings: Settings, withRing: boolean): void {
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

  private async redraw(key: KeyAction<Settings>, settings: Settings): Promise<void> {
    try {
      const steam = await tryGetSteam();
      if (steam) await this.showIcon(key, steam, settings.id);
    } catch (error) {
      streamDeck.logger.error(`[App2] Failed to redraw a key: ${error}`);
    }
  }

  private async run(key: KeyAction<Settings>, settings: Settings, gesture: Gesture): Promise<void> {
    const mode = actionOf(settings, gesture);
    if (mode === "none") return;

    streamDeck.logger.info(`[App2] ${gesture}: '${mode}' on app: ${settings.name} (${settings.id})`);
    try {
      const { params, accountName } = settings[gesture] ?? {};
      await this.perform(await getSteam(), { ...settings, params, accountName }, mode);
    } catch (error) {
      streamDeck.logger.error(`[App2] '${mode}' failed: ${error}`);
      await key.showAlert();
    }
  }
}
