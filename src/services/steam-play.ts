import fs from "fs/promises";

const linePattern = /^\[(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\] (.*)$/;

function parseTime(parts: string[]): Date {
  // Steam logs local time.
  const [year, month, day, hour, minute, second] = parts.map(Number);
  return new Date(year, month - 1, day, hour, minute, second);
}

/**
 * When the app's current session started, according to Steam's `gameprocess_log.txt`:
 * the first process Steam tracked for it since it last stopped, or since the client
 * started. `null` when the log has no running session of the app.
 */
export function parseSessionStart(log: string, appId: string): Date | null {
  let start: Date | null = null;

  for (const line of log.split(/\r?\n/)) {
    const match = linePattern.exec(line);
    if (!match) continue;

    const message = match[7];
    if (message === `Remove ${appId} from running list` || message.startsWith("Client version:")) {
      start = null;
    } else if (!start && message.startsWith(`AppID ${appId} adding PID `)) {
      start = parseTime(match.slice(1, 7));
    }
  }

  return start;
}

/**
 * Like `parseSessionStart`, from the log file; `null` when it cannot be read.
 */
export async function readSessionStart(file: string, appId: string): Promise<Date | null> {
  try {
    return parseSessionStart(await fs.readFile(file, "utf8"), appId);
  } catch {
    return null;
  }
}

/**
 * The processes of the app Steam is tracking right now, according to
 * `gameprocess_log.txt`.
 */
export function parseTrackedPids(log: string, appId: string): number[] {
  const pids = new Set<number>();

  for (const line of log.split(/\r?\n/)) {
    const message = linePattern.exec(line)?.[7];
    if (!message) continue;

    if (message === `Remove ${appId} from running list` || message.startsWith("Client version:")) {
      pids.clear();
      continue;
    }

    const change = /^AppID (\d+) (adding|no longer tracking) PID (\d+)\b/.exec(message);
    if (change?.[1] !== appId) continue;

    if (change[2] === "adding") pids.add(Number(change[3]));
    else pids.delete(Number(change[3]));
  }

  return [...pids];
}

/**
 * Like `parseTrackedPids`, from the log file; empty when it cannot be read.
 */
export async function readTrackedPids(file: string, appId: string): Promise<number[]> {
  try {
    return parseTrackedPids(await fs.readFile(file, "utf8"), appId);
  } catch {
    return [];
  }
}

export type LastPlayed = { appId: string; at: Date };

/**
 * Which of the given apps was played last, and until when, according to
 * `gameprocess_log.txt`. (Steam's own `LastPlayed` will not do: installing a game
 * sets it, too.)
 */
export function parseLastPlayed(log: string, appIds: ReadonlySet<string>): LastPlayed | null {
  let last: LastPlayed | null = null;

  for (const line of log.split(/\r?\n/)) {
    const match = linePattern.exec(line);
    const appId = /^Remove (\d+) from running list$/.exec(match?.[7] ?? "")?.[1];
    if (match && appId && appIds.has(appId)) last = { appId, at: parseTime(match.slice(1, 7)) };
  }

  return last;
}

/**
 * Like `parseLastPlayed`, from the log file; `null` when it cannot be read.
 */
export async function readLastPlayed(file: string, appIds: ReadonlySet<string>): Promise<LastPlayed | null> {
  try {
    return parseLastPlayed(await fs.readFile(file, "utf8"), appIds);
  } catch {
    return null;
  }
}
