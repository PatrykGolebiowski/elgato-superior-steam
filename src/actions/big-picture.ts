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

// Changes arrive through Steam's log (see `setBigPicture`); this only catches a missed one.
const FALLBACK_POLL_INTERVAL_MS = 30000;

/**
 * Enable/disable steam's Big Picture mode.
 */
@action({ UUID: "com.humhunch.superior-steam.big-picture" })
export class BigPicture extends SingletonAction {
  private pollTimer: NodeJS.Timeout | null = null;
  private polling = false;
  private bigPicture = false;

  /** What each key currently shows, so an unchanged key is not redrawn. */
  private shown = new Map<string, "disabled" | "off" | "on">();

  private get keys(): KeyAction<JsonObject>[] {
    return [...this.actions].filter((action): action is KeyAction<JsonObject> => action.isKey());
  }

  /**
   * Show the current state on a key: grayed out when Steam is off, otherwise on/off.
   */
  private async show(key: KeyAction<JsonObject>, steamRunning: boolean): Promise<void> {
    const next = !steamRunning ? "disabled" : this.bigPicture ? "on" : "off";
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

  private async showAll(steamRunning: boolean): Promise<void> {
    try {
      await Promise.all(this.keys.map((key) => this.show(key, steamRunning)));
    } catch (error) {
      streamDeck.logger.error(`[BigPicture] Failed to update keys: ${error}`);
    }
  }

  /**
   * Steam reported that Big Picture was opened or closed.
   */
  async setBigPicture(bigPicture: boolean): Promise<void> {
    this.bigPicture = bigPicture;
    await this.showAll(getSteamRunning());
  }

  /**
   * Read the Big Picture state again and update all visible keys.
   */
  async refresh(steamRunning: boolean): Promise<void> {
    try {
      let bigPicture = false;
      if (steamRunning) {
        const steam = await tryGetSteam();
        bigPicture = steam ? await steam.isBigPictureRunning() : false;
      }
      this.bigPicture = bigPicture;
    } catch (error) {
      streamDeck.logger.error(`[BigPicture] Failed to read state: ${error}`);
    }

    await this.showAll(steamRunning);
  }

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

  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    if (!ev.action.isKey()) return;

    this.startPolling();

    // A key that (re)appears shows its manifest state, whatever was sent before.
    this.shown.delete(ev.action.id);

    try {
      await this.show(ev.action, getSteamRunning());
    } catch (error) {
      streamDeck.logger.error(`[BigPicture] Failed to show state: ${error}`);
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

      // The keys follow once Steam reports the change, which takes a moment.
      if (this.bigPicture) {
        await steam.exitBigPicture();
      } else {
        await steam.launchBigPicture();
      }
    } catch (error) {
      streamDeck.logger.error(`[BigPicture] Failed to toggle Big Picture: ${error}`);
      await ev.action.showAlert();
    }
  }
}
