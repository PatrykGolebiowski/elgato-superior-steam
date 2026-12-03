import streamDeck, {
  action,
  KeyDownEvent,
  SingletonAction,
  JsonValue,
  DidReceiveSettingsEvent,
  SendToPluginEvent,
  WillAppearEvent,
} from "@elgato/streamdeck";
import { DataSourcePayload, DataSourceResult } from "../types/sdpi";
import { getSteam, tryGetSteam } from "../services/steam-singleton";
import { compositeAppIcon } from "../services/image-compositor";

type Settings = {
  accountName: string;
  personaName: string;
};

async function isSteamRunningSetting(): Promise<boolean> {
  const globalSettings = await streamDeck.settings.getGlobalSettings<PluginGlobalSettings>();
  return globalSettings.steamRunning ?? true;
}

/**
 * Launch Steam with a specific user account.
 */
@action({ UUID: "com.humhunch.superior-steam.launch-account" })
export class LaunchAccount extends SingletonAction<Settings> {
  /**
   * Avatar image for the key, or `undefined` (= manifest default) when the user has no cached avatar.
   */
  private avatarImage(user: SteamUser, steamRunning: boolean): string | undefined {
    if (!user.avatarBase64) return undefined;
    if (!steamRunning) {
      return compositeAppIcon(user.avatarBase64, { grayscale: true });
    }
    return user.avatarBase64;
  }

  override async onWillAppear(ev: WillAppearEvent<Settings>): Promise<void> {
    const payload = ev.payload.settings;
    if (!payload.accountName) return;

    // Restore the avatar image when action appears
    try {
      const steam = await tryGetSteam();
      const user = steam?.getLoggedInUsers().find((user) => user.accountName === payload.accountName);

      if (user) {
        await ev.action.setImage(this.avatarImage(user, await isSteamRunningSetting()));
      }
    } catch (error) {
      streamDeck.logger.error(`[LaunchAccount] Failed to restore avatar: ${error}`);
    }
  }

  override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<Settings>): Promise<void> {
    const payload = ev.payload.settings;
    if (!payload.accountName) return;

    try {
      // Look up and store the persona name when account name changes
      const steam = await tryGetSteam();
      const user = steam?.getLoggedInUsers().find((user) => user.accountName === payload.accountName);

      if (user) {
        // Update persona name if different
        if (payload.personaName !== user.personaName) {
          await ev.action.setSettings({ ...payload, personaName: user.personaName });
        }

        // Set the avatar image
        await ev.action.setImage(this.avatarImage(user, await isSteamRunningSetting()));
      }
    } catch (error) {
      streamDeck.logger.error(`[LaunchAccount] Failed to apply settings: ${error}`);
    }
  }

  /**
   * Refresh all visible LaunchAccount action icons to reflect the current Steam running state.
   */
  async refresh(steamRunning: boolean): Promise<void> {
    const steam = await tryGetSteam();
    if (!steam) return;

    for (const action of this.actions) {
      try {
        const settings = await action.getSettings();
        if (!settings.accountName) continue;

        const user = steam.getLoggedInUsers().find((u) => u.accountName === settings.accountName);
        if (user) {
          await action.setImage(this.avatarImage(user, steamRunning));
        }
      } catch (error) {
        streamDeck.logger.error(`[LaunchAccount] Failed to refresh avatar: ${error}`);
      }
    }
  }

  override async onSendToPlugin(ev: SendToPluginEvent<JsonValue, Settings>): Promise<void> {
    // Handle datasource requests
    if (ev.payload instanceof Object && "event" in ev.payload && ev.payload.event === "steamUsers") {
      // Always answer, otherwise the property inspector stays on "Loading..."
      const steam = await tryGetSteam();
      const items: DataSourceResult = (steam?.getLoggedInUsers() ?? []).map((user) => ({
        value: user.accountName,
        label: user.personaName || user.accountName,
      }));

      await streamDeck.ui.current?.sendToPropertyInspector({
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
