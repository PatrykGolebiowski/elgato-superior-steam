import streamDeck from "@elgato/streamdeck";
import { Steam } from "./steam";

let steamPromise: Promise<Steam> | null = null;

/**
 * Get the shared Steam instance, creating it if it doesn't exist.
 * This ensures Steam is initialized only once across the entire plugin,
 * even if called multiple times simultaneously.
 */
export function getSteam(): Promise<Steam> {
  if (!steamPromise) {
    const pending = Steam.create().catch((error) => {
      // Do not cache a failed initialization - the next call retries.
      if (steamPromise === pending) {
        steamPromise = null;
      }
      throw error;
    });
    steamPromise = pending;
  }

  return steamPromise;
}

/**
 * Like `getSteam()`, but resolves to `null` instead of rejecting when Steam
 * cannot be initialized (not installed, unreadable config, ...).
 */
export async function tryGetSteam(): Promise<Steam | null> {
  try {
    return await getSteam();
  } catch (error) {
    streamDeck.logger.warn(`[Steam] Steam is unavailable: ${error}`);
    return null;
  }
}

/**
 * Reset the Steam singleton (dev function - for testing)
 */
export function resetSteam(): void {
  steamPromise = null;
}

/**
 * Sync plugin global settings with current Steam state.
 * Merges provided overrides with existing settings and updates lastUpdated timestamp.
 */
export async function syncGlobalSettings(
  overrides?: Partial<PluginGlobalSettings>,
): Promise<void> {
  const currentSettings =
    await streamDeck.settings.getGlobalSettings<PluginGlobalSettings>();

  const updatedSettings: PluginGlobalSettings = {
    ...currentSettings,
    ...overrides,
    lastUpdated: new Date().toISOString(),
  };

  await streamDeck.settings.setGlobalSettings(updatedSettings);
}
