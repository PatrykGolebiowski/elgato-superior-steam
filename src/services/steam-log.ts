import fs from "fs/promises";

import { fromRunningListId } from "./steam-shortcuts";

/**
 * Something Steam reported in `logs/gameprocess_log.txt`.
 *
 * - `uiMode`: Steam switched between the desktop client and Big Picture.
 * - `apps`: an app started or stopped; the running app has to be read again.
 *   `stoppedAppIds` lists the apps Steam reported as no longer running.
 */
export type SteamLogEvent = { type: "uiMode"; bigPicture: boolean } | { type: "apps"; stoppedAppIds: string[] };

// UI mode Steam logs for Big Picture (the desktop client is 7).
const BIG_PICTURE_UI_MODE = 4;

const uiModePattern = /\bUI mode \(\d+->(\d+)\)/;
// A non-Steam game is removed by its app ID as a signed number.
const stoppedPattern = /\bRemove (-?\d+) from running list\b/;
const appsPattern = /\bAppID \d+ (?:adding PID|no longer tracking PID)\b/;

/**
 * Parse one line of `gameprocess_log.txt`, e.g.
 *
 *   [2026-12-04 10:56:26] SSGL: UI mode (7->4)
 *   [2026-12-04 09:13:55] AppID 632360 adding PID 22592 as a tracked process "..."
 *   [2026-12-04 10:52:04] Remove 632360 from running list
 */
export function parseSteamLogLine(line: string): SteamLogEvent | null {
  const uiMode = uiModePattern.exec(line);
  if (uiMode) {
    return { type: "uiMode", bigPicture: Number(uiMode[1]) === BIG_PICTURE_UI_MODE };
  }

  const stopped = stoppedPattern.exec(line);
  if (stopped) {
    return { type: "apps", stoppedAppIds: [fromRunningListId(stopped[1])] };
  }

  if (appsPattern.test(line)) {
    return { type: "apps", stoppedAppIds: [] };
  }

  return null;
}

// Enough to hold the last UI mode change in all but very long sessions.
const TAIL_BYTES = 64 * 1024;

async function readTail(file: string, bytes: number | null): Promise<string> {
  const handle = await fs.open(file, "r");
  try {
    const { size } = await handle.stat();
    const from = bytes === null ? 0 : Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - from);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, from);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

function lastUiMode(text: string): boolean | null {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const event = parseSteamLogLine(lines[i]);
    if (event?.type === "uiMode") return event.bigPicture;
  }
  return null;
}

/**
 * Whether Steam is in Big Picture, according to the last UI mode it logged.
 * Steam logs its UI mode on startup, so the last entry belongs to the running client.
 * Resolves to `false` when the log is missing or says nothing.
 */
export async function readBigPictureState(file: string): Promise<boolean> {
  try {
    const recent = lastUiMode(await readTail(file, TAIL_BYTES));
    if (recent !== null) return recent;

    return lastUiMode(await readTail(file, null)) ?? false;
  } catch {
    return false;
  }
}

/**
 * Follows a log file of Steam and hands over the lines written to it, as they are written.
 *
 * Steam offers no notification for "an app started" or "Big Picture opened",
 * but it logs both immediately. The file is followed by checking its size,
 * which costs no process and next to no time, so it can be done often; the
 * expensive checks then only run when Steam actually reported something.
 * (A directory watcher is not enough: Windows only reports writes to a file
 * that is held open once something looks at it.)
 */
export class LogFollower {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private offset: number | null = null;
  private partialLine = "";

  constructor(
    private readonly file: string,
    private readonly onLines: (lines: string[]) => void,
    private readonly intervalMs = 250,
  ) {}

  start(): void {
    if (this.timer) return;

    this.timer = setInterval(() => {
      void this.poll();
    }, this.intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.offset = null;
    this.partialLine = "";
  }

  /**
   * Read what was appended since the last call and report it. Exposed for tests.
   */
  async poll(): Promise<void> {
    if (this.busy) return;
    this.busy = true;

    try {
      const size = await this.size();
      if (size === null) return;

      // First look at the file: only what is written from now on is news.
      if (this.offset === null) {
        this.offset = size;
        return;
      }

      // Steam rotated the log; everything in the new file is new.
      if (size < this.offset) {
        this.offset = 0;
        this.partialLine = "";
      }
      if (size === this.offset) return;

      const text = await this.read(this.offset, size);
      this.offset = size;

      const lines = (this.partialLine + text).split(/\r?\n/);
      this.partialLine = lines.pop() ?? "";

      if (lines.length > 0) this.onLines(lines);
    } catch {
      // The log is unreadable right now (Steam is rotating it, ...) - try again next time.
    } finally {
      this.busy = false;
    }
  }

  private async size(): Promise<number | null> {
    try {
      return (await fs.stat(this.file)).size;
    } catch {
      return null; // no log (yet)
    }
  }

  private async read(from: number, to: number): Promise<string> {
    const handle = await fs.open(this.file, "r");
    try {
      const buffer = Buffer.alloc(to - from);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, from);
      return buffer.toString("utf8", 0, bytesRead);
    } finally {
      await handle.close();
    }
  }
}

/**
 * Follows Steam's process log and reports apps starting/stopping and Big Picture
 * being toggled.
 */
export class SteamLogWatcher {
  private readonly follower: LogFollower;

  constructor(
    file: string,
    private readonly onEvent: (event: SteamLogEvent) => void,
    intervalMs = 250,
  ) {
    this.follower = new LogFollower(file, (lines) => this.report(lines), intervalMs);
  }

  start(): void {
    this.follower.start();
  }

  stop(): void {
    this.follower.stop();
  }

  /**
   * Read what was appended since the last call and report it. Exposed for tests.
   */
  poll(): Promise<void> {
    return this.follower.poll();
  }

  private report(lines: string[]): void {
    let apps = false;
    const stoppedAppIds = new Set<string>();

    for (const line of lines) {
      const event = parseSteamLogLine(line);
      if (!event) continue;

      if (event.type === "apps") {
        // An app starting or stopping logs several lines; one report is enough.
        apps = true;
        event.stoppedAppIds.forEach((appId) => stoppedAppIds.add(appId));
      } else {
        this.onEvent(event);
      }
    }

    if (apps) {
      this.onEvent({ type: "apps", stoppedAppIds: [...stoppedAppIds] });
    }
  }
}
