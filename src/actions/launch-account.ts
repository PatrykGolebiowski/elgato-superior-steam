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
import { compositeAppIcon } from "../services/image-compositor";
import {
  EquippedItems,
  FramedAvatar,
  getEquippedItems,
  getProfileAvatar,
  renderFramedAvatar,
} from "../services/steam-profile";

/** How the avatar frame the account has equipped on Steam is shown on the key. */
type AvatarFrameMode = "none" | "static" | "animated";

type Settings = {
  accountName: string;
  personaName: string;
  avatarFrame?: AvatarFrameMode;
};

const DEFAULT_AVATAR_FRAME_MODE: AvatarFrameMode = "static";

type Animation = { timer: NodeJS.Timeout; busy: boolean; index: number };

// How often Steam's cached avatars are checked for a change (a look at a few files).
const AVATAR_CHECK_INTERVAL_MS = 5000;
// Every this many avatar checks, the avatars on the accounts' Steam profiles are
// checked too (asks Steam): its client does not always renew its cached copy.
const PROFILE_CHECK_EVERY = 12;
// Every this many avatar checks, the equipped avatar frames are checked too (asks Steam).
const FRAME_CHECK_EVERY = 120;

/**
 * Launch Steam with a specific user account.
 */
@action({ UUID: "com.humhunch.superior-steam.launch-account" })
export class LaunchAccount extends SingletonAction<Settings> {
  /** Running frame animations, by key. */
  private animations = new Map<string, Animation>();

  /** Counts renders per key, so a slow one (frame download) does not overwrite a newer one. */
  private renders = new Map<string, number>();

  /** Avatars drawn with their frame, per account and kind, so they are drawn once and shared between keys. */
  private framedAvatars = new Map<string, { avatar: string; items: EquippedItems; rendered: Promise<FramedAvatar> }>();

  /** The profile items last used for each account's keys, to notice a change. */
  private shownItems = new Map<string, EquippedItems>();

  /** The avatar on each account's Steam profile, once known; newer than Steam's cached copy. */
  private profileAvatars = new Map<string, string>();

  /** Account shown on each visible key (action ID -> SteamID). */
  private keyAccounts = new Map<string, string>();

  private syncTimer: NodeJS.Timeout | null = null;
  private syncing = false;
  private syncChecks = 0;

  /**
   * While account keys are visible, keep them in step with Steam: an avatar or
   * avatar frame changed there shows up on the keys by itself.
   */
  private startSync(): void {
    if (this.syncTimer) return;
    this.syncChecks = 0;

    this.syncTimer = setInterval(async () => {
      if (this.syncing) return;
      this.syncing = true;
      try {
        await this.sync();
      } catch (error) {
        streamDeck.logger.error(`[LaunchAccount] Failed to sync avatars: ${error}`);
      } finally {
        this.syncing = false;
      }
    }, AVATAR_CHECK_INTERVAL_MS);
  }

  private stopSync(): void {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  private async sync(): Promise<void> {
    const steam = await tryGetSteam();
    if (!steam) return;

    // Steam rewrites its cached avatar when an account changes it. Whoever just
    // changed their avatar may have changed the frame as well: ask about that too.
    const cacheChanged = await steam.refreshUserAvatars();
    const check = this.syncChecks++;

    // The profile is asked on the first check, then every now and then, and at
    // once when the cached copy changed (which says the avatar just changed).
    let avatarsChanged = cacheChanged;
    if (cacheChanged || check % PROFILE_CHECK_EVERY === 0) {
      for (const steamId64 of new Set(this.keyAccounts.values())) {
        const avatar = await getProfileAvatar(steamId64, { recheck: true });
        if (avatar && avatar !== this.profileAvatars.get(steamId64)) {
          this.profileAvatars.set(steamId64, avatar);
          avatarsChanged = true;
        }
      }
    }

    const checkFrames = avatarsChanged || (check + 1) % FRAME_CHECK_EVERY === 0;

    let framesChanged = false;
    if (checkFrames) {
      for (const [steamId64, shown] of this.shownItems) {
        const items = await getEquippedItems(steamId64, { recheck: avatarsChanged });
        if (items.frame !== shown.frame || items.animatedAvatar !== shown.animatedAvatar) framesChanged = true;
      }
    }

    if (avatarsChanged || framesChanged) {
      streamDeck.logger.info("[LaunchAccount] Avatar changed on Steam, updating keys");
      await this.refresh(getSteamRunning());
    }
  }

  private stopAnimation(actionId: string): void {
    const animation = this.animations.get(actionId);
    if (animation) {
      clearInterval(animation.timer);
      this.animations.delete(actionId);
    }
  }

  /**
   * The avatar with its avatar frame drawn around it: one image, or the whole
   * animation (of the frame, and of the avatar when the account has an animated one).
   */
  private getFramedAvatar(user: SteamUser, items: EquippedItems, animated: boolean): Promise<FramedAvatar> {
    const cacheKey = `${user.steamId64}:${animated ? "animated" : "static"}`;
    const cached = this.framedAvatars.get(cacheKey);
    if (
      cached &&
      cached.avatar === user.avatarBase64 &&
      cached.items.frame === items.frame &&
      cached.items.animatedAvatar === items.animatedAvatar
    ) {
      return cached.rendered;
    }

    const avatarPng = Buffer.from(user.avatarBase64.slice(user.avatarBase64.indexOf(",") + 1), "base64");
    const rendered = renderFramedAvatar(avatarPng, items.frame, {
      animated,
      animatedAvatarGif: items.animatedAvatar,
    });
    this.framedAvatars.set(cacheKey, { avatar: user.avatarBase64, items, rendered });

    // Do not keep a failure: the next render tries again.
    rendered.catch(() => this.framedAvatars.delete(cacheKey));
    return rendered;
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
    const account = steam?.getLoggedInUsers().find((user) => user.accountName === settings.accountName);
    if (!account) return;
    this.keyAccounts.set(key.id, account.steamId64);

    // The avatar on the account's profile when known, else the copy Steam cached.
    const user = { ...account, avatarBase64: this.profileAvatars.get(account.steamId64) ?? account.avatarBase64 };

    // No cached avatar: `undefined` restores the image defined in the manifest.
    if (!user.avatarBase64) {
      await key.setImage(undefined);
      return;
    }

    const plainAvatar = steamRunning ? user.avatarBase64 : compositeAppIcon(user.avatarBase64, { grayscale: true });
    const mode = settings.avatarFrame ?? DEFAULT_AVATAR_FRAME_MODE;
    if (mode === "none") {
      this.shownItems.delete(user.steamId64);
      await key.setImage(plainAvatar);
      return;
    }

    // The profile items may have to be downloaded and drawn first; show the avatar meanwhile.
    await key.setImage(plainAvatar);
    const items = await getEquippedItems(user.steamId64);
    this.shownItems.set(user.steamId64, items);
    if (this.renders.get(key.id) !== render) return;

    // Show a still image at once; drawing a whole animation takes a moment.
    if (items.frame) {
      const still = await this.getFramedAvatar(user, items, false);
      if (this.renders.get(key.id) !== render || still.images.length === 0) return;
      await key.setImage(steamRunning ? still.images[0] : compositeAppIcon(still.images[0], { grayscale: true }));
    }

    // Grayed out (Steam is off) keys stand still.
    if (mode !== "animated" || !steamRunning) return;
    if (!items.frame && !items.animatedAvatar) return;

    const { images, frameDelayMs } = await this.getFramedAvatar(user, items, true);
    if (this.renders.get(key.id) !== render || images.length < 2 || frameDelayMs <= 0) return;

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
      }, frameDelayMs),
    };
    this.animations.set(key.id, animation);
  }

  override async onWillAppear(ev: WillAppearEvent<Settings>): Promise<void> {
    if (!ev.action.isKey()) return;

    this.startSync();

    try {
      await this.render(ev.action, ev.payload.settings, getSteamRunning());
    } catch (error) {
      streamDeck.logger.error(`[LaunchAccount] Failed to restore avatar: ${error}`);
    }
  }

  override onWillDisappear(ev: WillDisappearEvent<Settings>): void {
    this.stopAnimation(ev.action.id);
    this.renders.delete(ev.action.id);
    this.keyAccounts.delete(ev.action.id);

    const remaining = [...this.actions].filter((action) => action.isKey() && action.id !== ev.action.id);
    if (remaining.length === 0) {
      this.stopSync();
      this.shownItems.clear();
    }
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
