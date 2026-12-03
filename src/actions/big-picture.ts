import streamDeck, { action, KeyDownEvent, SingletonAction, WillAppearEvent } from "@elgato/streamdeck";
import { getSteam, tryGetSteam } from "../services/steam-singleton";

/**
 * Enable/disable steam's Big Picture mode.
 */
@action({ UUID: "com.humhunch.superior-steam.big-picture" })
export class BigPicture extends SingletonAction {
  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    if (!ev.action.isKey()) return;

    try {
      const steam = await tryGetSteam();
      if (!steam) return;

      const isRunning = await steam.isBigPictureRunning();
      await ev.action.setState(isRunning ? 1 : 0);
    } catch (error) {
      streamDeck.logger.error(`[BigPicture] Failed to read state: ${error}`);
    }
  }

  override async onKeyDown(ev: KeyDownEvent): Promise<void> {
    if (!ev.action.isKey()) return;

    try {
      const steam = await getSteam();
      const isBigPicture = await steam.isBigPictureRunning();

      if (!isBigPicture) {
        const success = await steam.launchBigPicture();
        await ev.action.setState(success ? 1 : 0);
      } else {
        await steam.exitBigPicture();
        await ev.action.setState(0);
      }
    } catch (error) {
      streamDeck.logger.error(`[BigPicture] Failed to toggle Big Picture: ${error}`);
      await ev.action.setState(0);
      await ev.action.showAlert();
    }
  }
}
