import fs from "fs/promises";
import path from "path";

/**
 * What Steam is doing about an app's update (or first download):
 *
 * - `none`: nothing to do, the app is up to date.
 * - `pending`: an update is needed but not being downloaded (waiting, queued, scheduled).
 * - `updating`: Steam is downloading or installing it now.
 * - `paused`: the update was started and then paused or suspended.
 * - `uninstalled`: Steam removed the app (or is removing it): it has no files to start.
 */
export type AppUpdateState = "none" | "pending" | "updating" | "paused" | "uninstalled";

const stateChangedPattern = /\bAppID (\d+) state changed : (.*)$/;

/**
 * Parse one line of Steam's `logs/content_log.txt`, e.g.
 *
 *   [2026-12-02 11:20:53] AppID 5032750 state changed : Update Required,Fully Installed,
 *   [2026-12-02 11:21:01] AppID 5032750 state changed : Update Required,Fully Installed,Update Queued,Update Running,Update Started,
 *   [2026-12-02 11:21:16] AppID 5032750 state changed : Update Required,Fully Installed,Update Queued,Update Started, (Suspended)
 *   [2026-12-02 14:54:05] AppID 5032750 state changed : Fully Installed,
 *   [2026-07-12 14:15:22] AppID 3489700 state changed : Update Required,Fully Installed,Files Missing,Uninstalling,
 *   [2026-07-12 14:15:23] AppID 3489700 state changed : Uninstalled,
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
  if (has("Uninstalled") || has("Uninstalling")) {
    state = "uninstalled";
  } else if (has("Update Running")) {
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

const updateStartedPattern = /\bupdate started : download (\d+)\//;
const depotChunksPattern = /\bDownloading (\d+) chunks for depot (\d+)\b/;

/**
 * Parse the line Steam logs when it starts downloading a depot (a part of an app), e.g.
 *
 *   [2026-12-04 19:39:54] Downloading 65521 chunks for depot 1091501 (3524634124112875626)
 *
 * When a paused download goes on, these are only the chunks that are left.
 */
export function parseDepotChunksLine(line: string): { depotId: string; chunks: number } | null {
  const match = depotChunksPattern.exec(line);
  return match ? { depotId: match[2], chunks: Number(match[1]) } : null;
}

// While it downloads an app, Steam keeps one `state_<app>_<depot>.patch` file per
// depot in `steamapps/downloading`: a 24-byte header ("MO42", 4 bytes, the manifest
// ID, then the depot's size in bytes) followed by one 24-byte record per chunk it
// has finished. The manifest's own `BytesDownloaded` is not written meanwhile.
const DEPOT_STATE_MAGIC = "MO42";
const DEPOT_STATE_HEADER_BYTES = 24;
const DEPOT_STATE_RECORD_BYTES = 24;
// Steam cuts depots into chunks of at most 1 MiB; used when the real count is unknown.
const MAX_CHUNK_BYTES = 1024 * 1024;

/**
 * What a depot's download state file says: the depot's size and how many of its
 * chunks are done. `null` when the header is not the expected one.
 */
export function parseDepotState(header: Uint8Array, fileSize: number): { bytes: number; chunksDone: number } | null {
  if (header.length < DEPOT_STATE_HEADER_BYTES) return null;

  const buffer = Buffer.from(header.buffer, header.byteOffset, header.byteLength);
  if (buffer.toString("latin1", 0, 4) !== DEPOT_STATE_MAGIC) return null;

  return {
    bytes: Number(buffer.readBigUInt64LE(16)),
    chunksDone: Math.max(0, Math.floor((fileSize - DEPOT_STATE_HEADER_BYTES) / DEPOT_STATE_RECORD_BYTES)),
  };
}

/**
 * How far the download of an app is, from 0 to 1, from the depot state files in a
 * library's `downloading` folder. `depotChunks` holds the chunk count Steam logged
 * per depot; a depot without one is estimated from its size. `null` when Steam
 * keeps no download state for the app there.
 */
export async function readDownloadProgress(
  downloadingDir: string,
  appId: string,
  depotChunks: ReadonlyMap<string, number>,
): Promise<number | null> {
  const pattern = new RegExp(`^state_${appId}_(\\d+)\\.patch$`);

  let names: string[];
  try {
    names = await fs.readdir(downloadingDir);
  } catch {
    return null; // nothing was ever downloaded to this library
  }

  let totalBytes = 0;
  let doneBytes = 0;

  for (const name of names) {
    const depotId = pattern.exec(name)?.[1];
    if (!depotId) continue;

    try {
      const handle = await fs.open(path.join(downloadingDir, name), "r");
      let state: ReturnType<typeof parseDepotState>;
      try {
        const header = Buffer.alloc(DEPOT_STATE_HEADER_BYTES);
        const { bytesRead } = await handle.read(header, 0, header.length, 0);
        state = parseDepotState(header.subarray(0, bytesRead), (await handle.stat()).size);
      } finally {
        await handle.close();
      }
      if (!state || state.bytes <= 0) continue;

      const chunks = depotChunks.get(depotId) ?? Math.ceil(state.bytes / MAX_CHUNK_BYTES);
      totalBytes += state.bytes;
      doneBytes += state.bytes * Math.min(1, state.chunksDone / Math.max(1, chunks));
    } catch {
      // Steam is replacing the file right now - leave this depot out this time
    }
  }

  return totalBytes > 0 ? doneBytes / totalBytes : null;
}

// Steam logs every state change, so the recent ones are near the end.
const TAIL_BYTES = 256 * 1024;

/**
 * What the recent part of Steam's content log says: the last update state of each
 * app and the chunk count of each depot it started downloading. Apps and depots
 * without a recent entry are missing. Both are empty when the log cannot be read.
 */
export async function readContentLog(
  file: string,
): Promise<{ states: Map<string, AppUpdateState>; depotChunks: Map<string, number> }> {
  const states = new Map<string, AppUpdateState>();
  const depotChunks = new Map<string, number>();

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

    let resumed = false;
    for (const line of text.split(/\r?\n/)) {
      const started = updateStartedPattern.exec(line);
      if (started) resumed = started[1] !== "0";

      const change = parseContentLogLine(line);
      if (change) states.set(change.appId, change.state);

      const depot = parseDepotChunksLine(line);
      if (depot) {
        const before = resumed ? (depotChunks.get(depot.depotId) ?? 0) : 0;
        depotChunks.set(depot.depotId, Math.max(before, depot.chunks));
      }
    }
  } catch {
    // no log (yet), or unreadable right now
  }

  return { states, depotChunks };
}
