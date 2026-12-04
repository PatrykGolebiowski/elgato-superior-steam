const MINI_PROFILE_URL = "https://steamcommunity.com/miniprofile/";
const REQUEST_TIMEOUT_MS = 5000;

/**
 * What the given app says its player is doing ("Main Menu"), from the account's
 * mini profile. `null` when the app says nothing, or the profile does not name it:
 * it may still name another app, or hide what is played.
 */
export function parseGameStatus(miniProfile: any, appId: string): string | null {
  const game = miniProfile?.in_game;
  // The profile gives no app ID, but the address of the app's picture holds it.
  if (!String(game?.logo).includes(`/apps/${appId}/`)) return null;

  return typeof game.rich_presence === "string" ? game.rich_presence.trim() || null : null;
}

/**
 * Read the status friends see below the game's name. Steam keeps it nowhere on this
 * PC, but shows it on the account's public mini profile. Rejects when that fails.
 */
export async function fetchGameStatus(accountId: number, appId: string): Promise<string | null> {
  // Steam lets the answer be cached for two minutes; a new address gets a fresh one.
  const response = await fetch(`${MINI_PROFILE_URL}${accountId}/json?t=${Date.now()}`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`The mini profile answered ${response.status}`);

  return parseGameStatus(await response.json(), appId);
}
