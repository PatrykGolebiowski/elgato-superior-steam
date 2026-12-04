import fs from "fs/promises";

/**
 * What Steam is doing about an app's update (or first download):
 *
 * - `none`: nothing to do, the app is up to date.
 * - `pending`: an update is needed but not being downloaded (waiting, queued, scheduled).
 * - `updating`: Steam is downloading or installing it now.
 * - `paused`: the update was started and then paused or suspended.
 */
export type AppUpdateState = "none" | "pending" | "updating" | "paused";

const stateChangedPattern = /\bAppID (\d+) state changed : (.*)$/;

/**
 * Parse one line of Steam's `logs/content_log.txt`, e.g.
 *
 *   [2026-12-02 11:20:53] AppID 5032750 state changed : Update Required,Fully Installed,
 *   [2026-12-02 11:21:01] AppID 5032750 state changed : Update Required,Fully Installed,Update Queued,Update Running,Update Started,
 *   [2026-12-02 11:21:16] AppID 5032750 state changed : Update Required,Fully Installed,Update Queued,Update Started, (Suspended)
 *   [2026-12-02 14:54:05] AppID 5032750 state changed : Fully Installed,
 *
 * Other lines give `null`.
 */
export function parseContentLogLine(line: string): { appId: string; state: AppUpdateState } | null {
  const match = stateChangedPattern.exec(line);
  if (!match) return null;

  const flags = match[2]
    .split(",")
    .map((flag) => flag.trim())
    .filter(Boolean);
  const has = (flag: string): boolean => flags.includes(flag);

  let state: AppUpdateState = "none";
  if (has("Update Running")) {
    state = "updating";
  } else if (has("Update Paused") || has("(Suspended)")) {
    state = "paused";
  } else if (has("Update Required")) {
    // Also while queued or delayed ("(Update delayed for 30 secs)").
    // "Update Queued" alone is only logged in passing when an update finishes.
    state = "pending";
  }

  return { appId: match[1], state };
}

// Bits of `StateFlags` in an app manifest (see `SteamStateFlags`).
const FLAG_UPDATE_REQUIRED = 2;
const FLAG_UPDATE_RUNNING = 256;
const FLAG_UPDATE_PAUSED = 512;

/**
 * The update state an app manifest's `StateFlags` describe. Steam writes the
 * manifest less often than its log, so this is only what to start from.
 */
export function updateStateFromFlags(stateFlags: number): AppUpdateState {
  if (stateFlags & FLAG_UPDATE_RUNNING) return "updating";
  if (stateFlags & FLAG_UPDATE_PAUSED) return "paused";
  if (stateFlags & FLAG_UPDATE_REQUIRED) return "pending";
  return "none";
}

/**
 * How far a download is, from 0 to 1, according to an app manifest's
 * `BytesDownloaded` / `BytesToDownload`; `null` when the manifest does not say.
 */
export function parseDownloadProgress(manifest: string): number | null {
  const total = Number(/"BytesToDownload"\s+"(\d+)"/.exec(manifest)?.[1]);
  const done = Number(/"BytesDownloaded"\s+"(\d+)"/.exec(manifest)?.[1]);
  if (!Number.isFinite(total) || !Number.isFinite(done) || total <= 0) return null;

  return Math.min(1, Math.max(0, done / total));
}

// Steam logs every state change, so the recent ones are near the end.
const TAIL_BYTES = 256 * 1024;

/**
 * The last update state Steam logged for each app in the recent part of its
 * content log. Apps without a recent entry are missing from the result.
 * Resolves to an empty map when the log cannot be read.
 */
export async function readUpdateStates(file: string): Promise<Map<string, AppUpdateState>> {
  const states = new Map<string, AppUpdateState>();

  try {
    const handle = await fs.open(file, "r");
    let text: string;
    try {
      const { size } = await handle.stat();
      const from = Math.max(0, size - TAIL_BYTES);
      const buffer = Buffer.alloc(size - from);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, from);
      text = buffer.toString("utf8", 0, bytesRead);
    } finally {
      await handle.close();
    }

    for (const line of text.split(/\r?\n/)) {
      const change = parseContentLogLine(line);
      if (change) states.set(change.appId, change.state);
    }
  } catch {
    // no log (yet), or unreadable right now
  }

  return states;
}
