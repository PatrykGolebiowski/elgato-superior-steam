import streamDeck from "@elgato/streamdeck";
import { SteamCmdResponse, SteamCmdApp } from "../types/steam-cmd.d";

export class SteamCMD {
  private static readonly debugPrefix = "[SteamCMD]";
  private static readonly steamCmdApiUrl = "https://api.steamcmd.net/v1/info";

  // App info rarely changes; keep it for the lifetime of the plugin process.
  private static readonly cache = new Map<string, SteamCmdApp>();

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
      streamDeck.logger.error(
        `${SteamCMD.debugPrefix} Error fetching app info: ${error}`,
      );
      return null;
    }
  }
}
