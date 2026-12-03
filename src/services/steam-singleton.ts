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
 * Drop the cached Steam instance; the next `getSteam()` re-reads everything.
 */
export function resetSteam(): void {
  steamPromise = null;
}

/**
 * Re-read registry, library and users (e.g. after a game was installed).
 */
export async function reloadSteam(): Promise<Steam | null> {
  resetSteam();
  return tryGetSteam();
}

let settingsQueue: Promise<void> = Promise.resolve();

/**
 * Merge the given values into the plugin's global settings.
 * Updates are serialized so concurrent callers cannot overwrite each other.
 */
export function syncGlobalSettings(
  overrides: Partial<PluginGlobalSettings>,
): Promise<void> {
  const run = settingsQueue.then(async () => {
    const currentSettings =
      await streamDeck.settings.getGlobalSettings<PluginGlobalSettings>();

    await streamDeck.settings.setGlobalSettings<PluginGlobalSettings>({
      steamRunning: currentSettings.steamRunning,
      clientIcons: currentSettings.clientIcons,
      ...overrides,
    });
  });

  settingsQueue = run.catch(() => undefined);
  return run;
}

/**
 * Whether Steam is running, as last reported by Stream Deck's application monitoring.
 */
export async function isSteamRunningSetting(): Promise<boolean> {
  const globalSettings =
    await streamDeck.settings.getGlobalSettings<PluginGlobalSettings>();
  return globalSettings.steamRunning ?? true;
}
