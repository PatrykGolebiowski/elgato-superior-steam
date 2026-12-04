import streamDeck, {
  action,
  KeyAction,
  KeyDownEvent,
  SingletonAction,
  DidReceiveSettingsEvent,
  SendToPluginEvent,
  WillAppearEvent,
  WillDisappearEvent,
} from "@elgato/streamdeck";
import type { JsonValue } from "@elgato/utils";
import { DataSourcePayload, DataSourceResult } from "../types/sdpi";
import { getSteam, getSteamRunning, reloadSteam, tryGetSteam } from "../services/steam-singleton";
import { compositeAppIcon, compositeFramedAvatar } from "../services/image-compositor";
import { AvatarFrame, getAvatarFrame } from "../services/steam-profile";

/** How the avatar frame the account has equipped on Steam is shown on the key. */
type AvatarFrameMode = "none" | "static" | "animated";

type Settings = {
  accountName: string;
  personaName: string;
  avatarFrame?: AvatarFrameMode;
};

const DEFAULT_AVATAR_FRAME_MODE: AvatarFrameMode = "static";

type Animation = { timer: NodeJS.Timeout; busy: boolean; index: number };

/**
 * Launch Steam with a specific user account.
 */
@action({ UUID: "com.humhunch.superior-steam.launch-account" })
export class LaunchAccount extends SingletonAction<Settings> {
  /** Running frame animations, by key. */
  private animations = new Map<string, Animation>();

  /** Counts renders per key, so a slow one (frame download) does not overwrite a newer one. */
  private renders = new Map<string, number>();

  /** Avatar + frame composites per account, so they are built once and shared between keys. */
  private framedAvatars = new Map<string, { avatar: string; images: string[] }>();

  private stopAnimation(actionId: string): void {
    const animation = this.animations.get(actionId);
    if (animation) {
      clearInterval(animation.timer);
      this.animations.delete(actionId);
    }
  }

  /**
   * The avatar with every (kept) frame of its avatar frame drawn around it.
   */
  private getFramedAvatars(user: SteamUser, frame: AvatarFrame): string[] {
    const cached = this.framedAvatars.get(user.steamId64);
    if (cached && cached.avatar === user.avatarBase64 && cached.images.length === frame.frames.length) {
      return cached.images;
    }

    const images = frame.frames.map((frameImage) => compositeFramedAvatar(user.avatarBase64, frameImage));
    this.framedAvatars.set(user.steamId64, { avatar: user.avatarBase64, images });
    return images;
  }

  /**
   * Draw the key for the account in its settings.
   */
  private async render(key: KeyAction<Settings>, settings: Settings, steamRunning: boolean): Promise<void> {
    const render = (this.renders.get(key.id) ?? 0) + 1;
    this.renders.set(key.id, render);
    this.stopAnimation(key.id);

    if (!settings.accountName) return;

    const steam = await tryGetSteam();
    const user = steam?.getLoggedInUsers().find((user) => user.accountName === settings.accountName);
    if (!user) return;

    // No cached avatar: `undefined` restores the image defined in the manifest.
    if (!user.avatarBase64) {
      await key.setImage(undefined);
      return;
    }

    const plainAvatar = steamRunning ? user.avatarBase64 : compositeAppIcon(user.avatarBase64, { grayscale: true });
    const mode = settings.avatarFrame ?? DEFAULT_AVATAR_FRAME_MODE;
    if (mode === "none") {
      await key.setImage(plainAvatar);
      return;
    }

    // The frame may have to be downloaded first; show the avatar meanwhile.
    await key.setImage(plainAvatar);
    const frame = await getAvatarFrame(user.steamId64);
    if (!frame || frame.frames.length === 0 || this.renders.get(key.id) !== render) return;

    // Grayed out (Steam is off) keys stand still.
    if (!steamRunning) {
      await key.setImage(compositeFramedAvatar(user.avatarBase64, frame.frames[0], { grayscale: true }));
      return;
    }

    const images = this.getFramedAvatars(user, frame);
    await key.setImage(images[0]);

    if (mode !== "animated" || images.length < 2 || frame.frameDelayMs <= 0) return;

    const animation: Animation = {
      busy: false,
      index: 0,
      timer: setInterval(() => {
        // Skip a frame rather than queue images up when Stream Deck is slow to take them.
        if (animation.busy) return;
        animation.busy = true;
        animation.index = (animation.index + 1) % images.length;

        key
          .setImage(images[animation.index])
          .catch((error) => streamDeck.logger.error(`[LaunchAccount] Failed to animate avatar: ${error}`))
          .finally(() => {
            animation.busy = false;
          });
      }, frame.frameDelayMs),
    };
    this.animations.set(key.id, animation);
  }

  override async onWillAppear(ev: WillAppearEvent<Settings>): Promise<void> {
    if (!ev.action.isKey()) return;

    try {
      await this.render(ev.action, ev.payload.settings, getSteamRunning());
    } catch (error) {
      streamDeck.logger.error(`[LaunchAccount] Failed to restore avatar: ${error}`);
    }
  }

  override onWillDisappear(ev: WillDisappearEvent<Settings>): void {
    this.stopAnimation(ev.action.id);
    this.renders.delete(ev.action.id);
  }

  override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<Settings>): Promise<void> {
    const payload = ev.payload.settings;
    if (!payload.accountName || !ev.action.isKey()) return;

    try {
      // Look up and store the persona name when account name changes
      const steam = await tryGetSteam();
      const user = steam?.getLoggedInUsers().find((user) => user.accountName === payload.accountName);

      if (user && payload.personaName !== user.personaName) {
        await ev.action.setSettings({ ...payload, personaName: user.personaName });
      }

      await this.render(ev.action, payload, getSteamRunning());
    } catch (error) {
      streamDeck.logger.error(`[LaunchAccount] Failed to apply settings: ${error}`);
    }
  }

  /**
   * Refresh all visible LaunchAccount action icons to reflect the current Steam running state.
   */
  async refresh(steamRunning: boolean): Promise<void> {
    await Promise.all(
      [...this.actions].map(async (action) => {
        if (!action.isKey()) return;

        try {
          await this.render(action, await action.getSettings(), steamRunning);
        } catch (error) {
          streamDeck.logger.error(`[LaunchAccount] Failed to refresh avatar: ${error}`);
        }
      }),
    );
  }

  override async onSendToPlugin(ev: SendToPluginEvent<JsonValue, Settings>): Promise<void> {
    // Handle datasource requests
    if (ev.payload instanceof Object && "event" in ev.payload && ev.payload.event === "steamUsers") {
      // Reload so newly installed apps / new accounts show up.
      // Always answer, otherwise the property inspector stays on "Loading..."
      const steam = await reloadSteam();
      const items: DataSourceResult = (steam?.getLoggedInUsers() ?? []).map((user) => ({
        value: user.accountName,
        label: user.personaName || user.accountName,
      }));

      await streamDeck.ui.sendToPropertyInspector({
        event: "steamUsers",
        items,
      } satisfies DataSourcePayload);
    }
  }

  override async onKeyDown(ev: KeyDownEvent<Settings>): Promise<void> {
    const settings = ev.payload.settings;

    if (!settings.accountName) {
      streamDeck.logger.warn(`[LaunchAccount] No account selected`);
      await ev.action.showAlert();
      return;
    }

    try {
      const steam = await getSteam();
      streamDeck.logger.info(`[LaunchAccount] Launching Steam with account: ${settings.personaName}`);
      await steam.startSteam(settings.accountName);
    } catch (error) {
      streamDeck.logger.error(`[LaunchAccount] Failed to launch Steam: ${error}`);
      await ev.action.showAlert();
    }
  }
}
