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
import type { Steam } from "../services/steam";

type ActionMode = 'launch' | 'news' | 'properties' | 'store' | 'community' | 'validate';

type Settings = {
  name: string;
  id: string;
  params?: string;
  actionMode?: ActionMode;
};

async function isSteamRunningSetting(): Promise<boolean> {
  const globalSettings = await streamDeck.settings.getGlobalSettings<PluginGlobalSettings>();
  return globalSettings.steamRunning ?? true;
}

/**
 * Get a list of installed Steam apps.
 */
@action({ UUID: "com.humhunch.superior-steam.run-app" })
export class App extends SingletonAction<Settings> {
  private async buildIcon(steam: Steam, appId: string, steamRunning: boolean): Promise<string | null> {
    const iconBase64 = await steam.getAppIconBase64(appId);
    if (!iconBase64) return null;

    if (!steamRunning) {
      return compositeAppIcon(iconBase64, { grayscale: true });
    }

    return iconBase64;
  }

  override async onWillAppear(ev: WillAppearEvent<Settings>): Promise<void> {
    const payload = ev.payload.settings;
    if (!payload.id) return;

    // Restore the app icon when the action appears (with state-based effects)
    try {
      const steam = await tryGetSteam();
      if (!steam) return;

      const iconBase64 = await this.buildIcon(steam, payload.id, await isSteamRunningSetting());
      if (iconBase64) {
        await ev.action.setImage(iconBase64);
      }
    } catch (error) {
      streamDeck.logger.error(`[App] Failed to restore app icon: ${error}`);
    }
  }

  override async onDidReceiveSettings(
    ev: DidReceiveSettingsEvent<Settings>,
  ): Promise<void> {
    const payload = ev.payload.settings;
    if (!payload.id) return;

    try {
      const steam = await tryGetSteam();
      if (!steam) return;

      // Look up and store the game name when ID changes
      const steamApp = steam.getAppById(payload.id);
      if (steamApp && payload.name !== steamApp.name) {
        await ev.action.setSettings({ ...payload, name: steamApp.name });
      }

      // Set the app icon (with state-based effects)
      const iconBase64 = await this.buildIcon(steam, payload.id, await isSteamRunningSetting());
      if (iconBase64) {
        await ev.action.setImage(iconBase64);
      }
    } catch (error) {
      streamDeck.logger.error(`[App] Failed to apply settings: ${error}`);
    }
  }

  /**
   * Refresh all visible App action icons to reflect the current Steam running state.
   */
  async refresh(steamRunning: boolean): Promise<void> {
    const steam = await tryGetSteam();
    if (!steam) return;

    for (const action of this.actions) {
      try {
        const settings = await action.getSettings();
        if (!settings.id) continue;

        const iconBase64 = await this.buildIcon(steam, settings.id, steamRunning);
        if (iconBase64) {
          await action.setImage(iconBase64);
        }
      } catch (error) {
        streamDeck.logger.error(`[App] Failed to refresh icon: ${error}`);
      }
    }
  }

  override async onSendToPlugin(
    ev: SendToPluginEvent<JsonValue, Settings>,
  ): Promise<void> {
    // Handle datasource requests
    if (
      ev.payload instanceof Object &&
      "event" in ev.payload &&
      ev.payload.event === "installedApps"
    ) {
      // Always answer, otherwise the property inspector stays on "Loading..."
      const steam = await tryGetSteam();
      const items: DataSourceResult = (steam?.getInstalledApps() ?? [])
        .map((app) => ({
          value: String(app.id),
          label: app.name,
        }))
        .sort((a, b) => a.label.localeCompare(b.label));

      await streamDeck.ui.current?.sendToPropertyInspector({
        event: "installedApps",
        items,
      } satisfies DataSourcePayload);
    }
  }

  override async onKeyDown(ev: KeyDownEvent<Settings>): Promise<void> {
    const settings = ev.payload.settings;

    if (!settings.id) {
      streamDeck.logger.warn(`[App] No app selected`);
      await ev.action.showAlert();
      return;
    }

    const actionMode = settings.actionMode ?? 'launch';
    streamDeck.logger.info(
      `[App] Action '${actionMode}' on app: ${settings.name} (${settings.id})`,
    );

    try {
      const steam = await getSteam();

      switch (actionMode) {
        case 'launch':
          await steam.launchApp(settings.id, settings.params);
          break;
        case 'news':
          await steam.openAppNews(settings.id);
          break;
        case 'properties':
          await steam.openAppProperties(settings.id);
          break;
        case 'store':
          await steam.openAppStore(settings.id);
          break;
        case 'community':
          await steam.openAppCommunity(settings.id);
          break;
        case 'validate':
          await steam.validateApp(settings.id);
          break;
      }
    } catch (error) {
      streamDeck.logger.error(`[App] Action '${actionMode}' failed: ${error}`);
      await ev.action.showAlert();
    }
  }
}
