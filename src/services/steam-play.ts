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

export type SignIn = { accountId: number; at: Date };

/**
 * Which accounts signed in to Steam and when, oldest first, according to
 * `connection_log.txt`, e.g.
 *
 *   [2026-12-05 02:11:21] [Logged Off, 0, 0] [U:1:22202] CCMInterface::SetSteamID( [U:1:22202] )
 */
export function parseSignIns(log: string): SignIn[] {
  const signIns: SignIn[] = [];

  for (const line of log.split(/\r?\n/)) {
    const accountId = Number(/CCMInterface::SetSteamID\( \[U:1:(\d+)\] \)/.exec(line)?.[1] ?? 0);
    const match = accountId !== 0 && linePattern.exec(line);
    if (match && signIns.at(-1)?.accountId !== accountId) signIns.push({ accountId, at: parseTime(match.slice(1, 7)) });
  }

  return signIns;
}

export type LastPlayed = { appId: string; at: Date };

/**
 * Which of the given apps the account signed in last (see `parseSignIns`) played last,
 * and until when, according to `gameprocess_log.txt`. (Steam's own `LastPlayed` will
 * not do: installing a game sets it, too.)
 */
export function parseLastPlayed(
  log: string,
  appIds: ReadonlySet<string>,
  signIns: readonly SignIn[] = [],
): LastPlayed | null {
  const accountId = signIns.at(-1)?.accountId;
  let last: LastPlayed | null = null;

  for (const line of log.split(/\r?\n/)) {
    const match = linePattern.exec(line);
    const appId = /^Remove (\d+) from running list$/.exec(match?.[7] ?? "")?.[1];
    if (!match || !appId || !appIds.has(appId)) continue;

    const at = parseTime(match.slice(1, 7));
    // Nobody is known for a time before the connection log begins; count those games for everyone.
    const player = signIns.findLast((signIn) => signIn.at <= at)?.accountId ?? accountId;
    if (player === accountId) last = { appId, at };
  }

  return last;
}

/**
 * Like `parseLastPlayed`, from the log files; `null` when the process log cannot be read.
 * Without the connection log, the games of all accounts count.
 */
export async function readLastPlayed(
  file: string,
  connectionLog: string,
  appIds: ReadonlySet<string>,
): Promise<LastPlayed | null> {
  try {
    const signIns = parseSignIns(await fs.readFile(connectionLog, "utf8").catch(() => ""));
    return parseLastPlayed(await fs.readFile(file, "utf8"), appIds, signIns);
  } catch {
    return null;
  }
}
