import streamDeck from "@elgato/streamdeck";
import { SteamCmdResponse, SteamCmdApp } from "../types/steam-cmd.d";

type ClientIconListener = (clientIcons: Record<string, string>) => void;

export class SteamCMD {
  private static readonly debugPrefix = "[SteamCMD]";
  private static readonly steamCmdApiUrl = "https://api.steamcmd.net/v1/info";

  // App info rarely changes; keep it for the lifetime of the plugin process.
  private static readonly cache = new Map<string, SteamCmdApp>();

  // appId -> clienticon hash. Seeded from persisted settings so icons work offline.
  private static readonly clientIcons = new Map<string, string>();
  private static clientIconListener: ClientIconListener | null = null;

  /**
   * Load previously persisted clienticon hashes.
   */
  static seedClientIcons(clientIcons: Record<string, string> | undefined): void {
    for (const [appId, hash] of Object.entries(clientIcons ?? {})) {
      if (typeof hash === "string" && hash) {
        SteamCMD.clientIcons.set(appId, hash);
      }
    }
  }

  /**
   * Register a callback invoked whenever a new clienticon hash is learned.
   */
  static onClientIconsChanged(listener: ClientIconListener | null): void {
    SteamCMD.clientIconListener = listener;
  }

  /**
   * Get the clienticon hash of an app: from the local cache, otherwise from the API.
   */
  async getClientIcon(appId: string): Promise<string | null> {
    const known = SteamCMD.clientIcons.get(appId);
    if (known) {
      return known;
    }

    const app = await this.getApp(appId);
    const hash = app?.common?.clienticon;
    if (!hash) {
      return null;
    }

    SteamCMD.clientIcons.set(appId, hash);
    try {
      SteamCMD.clientIconListener?.(Object.fromEntries(SteamCMD.clientIcons));
    } catch (error) {
      streamDeck.logger.warn(
        `${SteamCMD.debugPrefix} Failed to persist client icons: ${error}`,
      );
    }

    return hash;
  }

  async getApp(appId: string): Promise<SteamCmdApp | null> {
    const cached = SteamCMD.cache.get(appId);
    if (cached) {
      return cached;
    }

    try {
      streamDeck.logger.debug(
        `${SteamCMD.debugPrefix} Fetching app info for app ${appId}`,
      );

      const response = await fetch(`${SteamCMD.steamCmdApiUrl}/${appId}`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        streamDeck.logger.warn(
          `${SteamCMD.debugPrefix} Failed to fetch app info: ${response.status}`,
        );
        return null;
      }

      const data = (await response.json()) as SteamCmdResponse;

      if (data.status !== "success") {
        streamDeck.logger.warn(
          `${SteamCMD.debugPrefix} API request was not successful: ${data.status}`,
        );
        return null;
      }

      const app = data?.data?.[appId];
      if (!app) {
        streamDeck.logger.warn(
          `${SteamCMD.debugPrefix} No app data found for app ${appId}`,
        );
        return null;
      }

      SteamCMD.cache.set(appId, app);
      return app;
    } catch (error) {
      streamDeck.logger.warn(
        `${SteamCMD.debugPrefix} Error fetching app info: ${error}`,
      );
      return null;
    }
  }
}
