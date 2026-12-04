import streamDeck, {
  action,
  KeyAction,
  KeyDownEvent,
  SingletonAction,
  WillAppearEvent,
  WillDisappearEvent,
} from "@elgato/streamdeck";
import type { JsonObject } from "@elgato/utils";
import { getSteam, getSteamRunning, tryGetSteam } from "../services/steam-singleton";

const DISABLED_IMAGE = "imgs/actions/steam/big_screen_disabled.svg";
const POLL_INTERVAL_MS = 5000;

/**
 * Enable/disable steam's Big Picture mode.
 */
@action({ UUID: "com.humhunch.superior-steam.big-picture" })
export class BigPicture extends SingletonAction {
  private pollTimer: NodeJS.Timeout | null = null;
  private polling = false;

  /** What each key currently shows, so an unchanged key is not redrawn on every poll. */
  private shown = new Map<string, "disabled" | "off" | "on">();

  private get keys(): KeyAction<JsonObject>[] {
    return [...this.actions].filter((action): action is KeyAction<JsonObject> => action.isKey());
  }

  /**
   * Show the given state on a key: grayed out when Steam is off, otherwise on/off.
   */
  private async show(key: KeyAction<JsonObject>, steamRunning: boolean, bigPicture: boolean): Promise<void> {
    const next = !steamRunning ? "disabled" : bigPicture ? "on" : "off";
    const previous = this.shown.get(key.id);
    if (previous === next) return;

    this.shown.set(key.id, next);

    if (next === "disabled") {
      await key.setState(0);
      await key.setImage(DISABLED_IMAGE);
      return;
    }

    // `undefined` restores the images defined in the manifest
    if (previous === undefined || previous === "disabled") {
      await key.setImage(undefined);
    }
    await key.setState(next === "on" ? 1 : 0);
  }

  /**
   * Update all visible keys to reflect whether Steam and Big Picture are running.
   */
  async refresh(steamRunning: boolean): Promise<void> {
    const keys = this.keys;
    if (keys.length === 0) return;

    try {
      let bigPicture = false;
      if (steamRunning) {
        const steam = await tryGetSteam();
        bigPicture = steam ? await steam.isBigPictureRunning() : false;
      }

      await Promise.all(keys.map((key) => this.show(key, steamRunning, bigPicture)));
    } catch (error) {
      streamDeck.logger.error(`[BigPicture] Failed to refresh state: ${error}`);
    }
  }

  /**
   * Steam does not notify us when Big Picture is closed from within Steam,
   * so poll while at least one key is visible.
   */
  private startPolling(): void {
    if (this.pollTimer) return;

    this.pollTimer = setInterval(async () => {
      if (this.polling) return;
      this.polling = true;
      try {
        // Nothing to check while Steam is off; launch/terminate events handle that.
        if (getSteamRunning()) {
          await this.refresh(true);
        }
      } catch (error) {
        streamDeck.logger.error(`[BigPicture] Polling failed: ${error}`);
      } finally {
        this.polling = false;
      }
    }, POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    if (!ev.action.isKey()) return;

    this.startPolling();

    // A key that (re)appears shows its manifest state, whatever was sent before.
    this.shown.delete(ev.action.id);

    try {
      await this.refresh(getSteamRunning());
    } catch (error) {
      streamDeck.logger.error(`[BigPicture] Failed to read state: ${error}`);
    }
  }

  override onWillDisappear(ev: WillDisappearEvent): void {
    this.shown.delete(ev.action.id);

    const remaining = this.keys.filter((key) => key.id !== ev.action.id);
    if (remaining.length === 0) {
      this.stopPolling();
    }
  }

  override async onKeyDown(ev: KeyDownEvent): Promise<void> {
    if (!ev.action.isKey()) return;

    try {
      const steam = await getSteam();
      const isBigPicture = await steam.isBigPictureRunning();

      // Every key of this action shows the same thing, so update them together.
      let bigPicture = false;
      if (!isBigPicture) {
        bigPicture = await steam.launchBigPicture();
      } else {
        await steam.exitBigPicture();
      }

      await Promise.all(this.keys.map((key) => this.show(key, true, bigPicture)));
    } catch (error) {
      streamDeck.logger.error(`[BigPicture] Failed to toggle Big Picture: ${error}`);
      await ev.action.showAlert();
    }
  }
}
