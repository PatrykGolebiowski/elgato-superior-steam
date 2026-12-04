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
import { AvatarTracker } from "../services/steam-avatar";
import {
  EquippedItems,
  FramedAvatar,
  getEquippedItems,
  hasEquippedItems,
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

// How often to look whether Steam's client noted a changed avatar (a look at a file's date).
const CLIENT_CHECK_INTERVAL_MS = 500;
// How often to ask Steam about each account's avatar and equipped profile items.
const STEAM_CHECK_INTERVAL_MS = 30 * 1000;
// How often to ask Steam about the equipped profile items. Its client writes its config
// when they change, which makes us ask at once; this is for changes it does not note.
const ITEMS_CHECK_INTERVAL_MS = 10 * 1000;
// Steam can name a new animated avatar before its client notes the new avatar it belongs
// to: how long to wait for that, so both are shown together.
const AVATAR_FOLLOWS_MS = 1500;
// Steam can take a moment to name the profile items that go with a new avatar:
// after a change, ask again after each of these pauses.
const SETTLE_PAUSES_MS = [1000, 2000, 3000, 4000];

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

  /** The avatar each account has right now; newer than the copy Steam's client keeps. */
  private avatars = new AvatarTracker();

  /** The animated avatar each account had before it changed its avatar, not to be shown again. */
  private outdated = new Map<string, ArrayBuffer | null>();

  /** Accounts with a new avatar whose profile items are being asked for: no use animating yet. */
  private awaitingItems = new Set<string>();

  /** Counts avatar changes per account, so following up on one stops at the next. */
  private changes = new Map<string, number>();

  /** Account shown on each visible key (action ID -> SteamID). */
  private keyAccounts = new Map<string, string>();

  /** When Steam was last asked about each account. */
  private steamChecks = new Map<string, number>();

  /** When Steam was last asked about each account's profile items. */
  private itemChecks = new Map<string, number>();

  private steamPath = "";
  private syncTimer: NodeJS.Timeout | null = null;

  /**
   * While account keys are visible, keep them in step with Steam: an avatar or
   * avatar frame changed there shows up on the keys by itself.
   */
  private startSync(): void {
    if (this.syncTimer) return;

    this.syncTimer = setInterval(() => {
      for (const steamId64 of new Set(this.keyAccounts.values())) {
        this.sync(steamId64).catch((error) => {
          streamDeck.logger.error(`[LaunchAccount] Failed to sync avatar: ${error}`);
        });
      }
    }, CLIENT_CHECK_INTERVAL_MS);
  }

  private stopSync(): void {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  private async sync(steamId64: string): Promise<void> {
    const known = this.avatars.image(steamId64) !== undefined;
    const wroteAt = this.avatars.clientWroteAt(steamId64);
    let changed = await this.avatars.checkClient(this.steamPath, steamId64);
    const clientWrote = this.avatars.clientWroteAt(steamId64) !== wroteAt;

    if (!changed && Date.now() - (this.steamChecks.get(steamId64) ?? 0) >= STEAM_CHECK_INTERVAL_MS) {
      this.steamChecks.set(steamId64, Date.now());
      changed = await this.avatars.checkProfile(steamId64);
    }

    if (!changed) {
      if (clientWrote || Date.now() - (this.itemChecks.get(steamId64) ?? 0) >= ITEMS_CHECK_INTERVAL_MS) {
        this.itemChecks.set(steamId64, Date.now());
        await this.recheckItems(steamId64);
      }
      return;
    }

    if (known) {
      await this.avatarChanged(steamId64);
    } else {
      await this.refresh(getSteamRunning(), steamId64);
    }
  }

  /**
   * Show an account's new avatar at once, and its animation as soon as Steam names it.
   */
  private async avatarChanged(steamId64: string): Promise<void> {
    streamDeck.logger.info("[LaunchAccount] Avatar changed on Steam, updating keys");

    const change = (this.changes.get(steamId64) ?? 0) + 1;
    this.changes.set(steamId64, change);
    const superseded = (): boolean => this.changes.get(steamId64) !== change;

    const shown = this.shownItems.get(steamId64);
    this.outdated.set(steamId64, shown?.animatedAvatar ?? null);

    if (!shown) {
      this.awaitingItems.delete(steamId64);
      await this.refresh(getSteamRunning(), steamId64);
      return; // only the plain avatar is shown
    }

    this.awaitingItems.add(steamId64);
    await Promise.all([
      this.refresh(getSteamRunning(), steamId64),
      getEquippedItems(steamId64, { recheck: true }), // never rejects
    ]);
    if (superseded()) return;
    this.awaitingItems.delete(steamId64);
    await this.refresh(getSteamRunning(), steamId64);

    for (const pause of SETTLE_PAUSES_MS) {
      await new Promise((resolve) => setTimeout(resolve, pause));
      if (superseded()) return;
      await this.recheckItems(steamId64, { avatarKnown: true });
    }

    // Steam still names the same animated avatar: then it is the right one after all.
    if (superseded()) return;
    this.outdated.delete(steamId64);
    await this.recheckItems(steamId64, { avatarKnown: true });
  }

  /**
   * The profile items to show for an account.
   */
  private async getItems(steamId64: string, options: { recheck?: boolean } = {}): Promise<EquippedItems> {
    const items = await getEquippedItems(steamId64, options);
    const outdated = items.animatedAvatar !== null && items.animatedAvatar === this.outdated.get(steamId64);
    return outdated ? { ...items, animatedAvatar: null } : items;
  }

  /**
   * Ask Steam for the profile items an account has equipped, and show them if they changed.
   * Unless `avatarKnown`, a new animated avatar may be the first sign of a new avatar.
   */
  private async recheckItems(steamId64: string, options: { avatarKnown?: boolean } = {}): Promise<void> {
    if (!this.shownItems.has(steamId64)) return;

    const change = this.changes.get(steamId64);
    const items = await this.getItems(steamId64, { recheck: true });

    if (!options.avatarKnown && items.animatedAvatar !== this.shownItems.get(steamId64)?.animatedAvatar) {
      await new Promise((resolve) => setTimeout(resolve, AVATAR_FOLLOWS_MS));
      if (this.changes.get(steamId64) !== change) return; // it came, and took the items along
      if (await this.avatars.checkProfile(steamId64)) return this.avatarChanged(steamId64);
    }

    const shown = this.shownItems.get(steamId64);
    if (shown && (items.frame !== shown.frame || items.animatedAvatar !== shown.animatedAvatar)) {
      streamDeck.logger.info("[LaunchAccount] Profile items changed on Steam, updating keys");
      await this.refresh(getSteamRunning(), steamId64);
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
    if (!steam || !account) return;
    this.steamPath = steam.getSteamPath();
    this.keyAccounts.set(key.id, account.steamId64);

    // The account's current avatar when known, else the copy Steam's client keeps.
    const user = { ...account, avatarBase64: this.avatars.image(account.steamId64) ?? account.avatarBase64 };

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

    // The profile items may have to be downloaded first; show the avatar meanwhile.
    if (!hasEquippedItems(user.steamId64)) await key.setImage(plainAvatar);
    const items = await this.getItems(user.steamId64);
    if (this.renders.get(key.id) !== render) return;
    this.shownItems.set(user.steamId64, items);

    // Show a still image at once; drawing a whole animation takes a moment.
    if (items.frame) {
      const still = await this.getFramedAvatar(user, items, false);
      if (this.renders.get(key.id) !== render || still.images.length === 0) return;
      await key.setImage(steamRunning ? still.images[0] : compositeAppIcon(still.images[0], { grayscale: true }));
    } else {
      await key.setImage(plainAvatar);
    }

    // Grayed out (Steam is off) keys stand still.
    if (mode !== "animated" || !steamRunning || this.awaitingItems.has(user.steamId64)) return;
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
    // Counted on rather than reset: a render still under way must not pass for a newer one.
    this.renders.set(ev.action.id, (this.renders.get(ev.action.id) ?? 0) + 1);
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
   * Refresh the visible LaunchAccount action icons (only those of one account
   * when given) to reflect the current Steam running state.
   */
  async refresh(steamRunning: boolean, steamId64?: string): Promise<void> {
    await Promise.all(
      [...this.actions].map(async (action) => {
        if (!action.isKey()) return;
        if (steamId64 && this.keyAccounts.get(action.id) !== steamId64) return;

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
