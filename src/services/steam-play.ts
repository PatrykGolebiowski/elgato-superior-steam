import fs from "fs/promises";

const linePattern = /^\[(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\] (.*)$/;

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
      // Steam logs local time.
      const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
      start = new Date(year, month - 1, day, hour, minute, second);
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
 * Which of the given apps was played last, according to `gameprocess_log.txt`.
 * (Steam's own `LastPlayed` will not do: installing a game sets it, too.)
 */
export function parseLastPlayed(log: string, appIds: ReadonlySet<string>): string | null {
  const stopped = [...log.matchAll(/\] Remove (\d+) from running list/g)].map((match) => match[1]);
  return stopped.findLast((appId) => appIds.has(appId)) ?? null;
}

/**
 * Like `parseLastPlayed`, from the log file; `null` when it cannot be read.
 */
export async function readLastPlayed(file: string, appIds: ReadonlySet<string>): Promise<string | null> {
  try {
    return parseLastPlayed(await fs.readFile(file, "utf8"), appIds);
  } catch {
    return null;
  }
}
