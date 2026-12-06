import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseSteamLogLine, readBigPictureState, SteamLogEvent, SteamLogWatcher } from "../../src/services/steam-log";

describe("parseSteamLogLine", () => {
  it("reports Big Picture being opened", () => {
    expect(parseSteamLogLine("[2026-12-04 10:56:26] SSGL: UI mode (7->4)")).toEqual({
      type: "uiMode",
      bigPicture: true,
    });
    expect(parseSteamLogLine("[2026-12-04 09:11:35] SSGL: UI mode (0->4)")).toEqual({
      type: "uiMode",
      bigPicture: true,
    });
  });

  it("reports Big Picture being closed", () => {
    expect(parseSteamLogLine("[2026-12-04 10:56:36] SSGL: UI mode (4->7)")).toEqual({
      type: "uiMode",
      bigPicture: false,
    });
  });

  it("reports apps starting and stopping", () => {
    const lines = [
      '[2026-12-04 09:13:55] AppID 632360 adding PID 22592 as a tracked process ""C:\\Games\\Game.exe""',
      "[2026-12-04 10:52:04] AppID 632360 no longer tracking PID 2396, exit code 0",
    ];

    for (const line of lines) {
      expect(parseSteamLogLine(line)).toEqual({ type: "apps", stoppedAppIds: [] });
    }
  });

  it("reports which app stopped", () => {
    expect(parseSteamLogLine("[2026-12-04 10:52:04] Remove 632360 from running list")).toEqual({
      type: "apps",
      stoppedAppIds: ["632360"],
    });
    // A non-Steam game is removed by its signed app ID, and reported by its game ID.
    expect(parseSteamLogLine("[2026-12-06 15:04:39] Remove -1692332769 from running list")).toEqual({
      type: "apps",
      stoppedAppIds: ["11178230176938983424"],
    });
  });

  it("ignores everything else", () => {
    expect(parseSteamLogLine("[2026-12-04 09:14:03] SSGL: persona state flags")).toBeNull();
    expect(parseSteamLogLine("[2026-12-04 09:15:37] SSGL: Game server change [632360]")).toBeNull();
    expect(parseSteamLogLine("")).toBeNull();
  });
});

describe("SteamLogWatcher", () => {
  let dir: string;
  let file: string;
  let events: SteamLogEvent[];
  let watcher: SteamLogWatcher;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "superior-steam-log-"));
    file = path.join(dir, "gameprocess_log.txt");
    events = [];
    watcher = new SteamLogWatcher(file, (event) => events.push(event));
  });

  afterEach(async () => {
    watcher.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("ignores what was in the log before it started", async () => {
    await fs.writeFile(file, "[x] SSGL: UI mode (7->4)\r\n");

    await watcher.poll();
    await watcher.poll();

    expect(events).toEqual([]);
  });

  it("reports appended lines once", async () => {
    await fs.writeFile(file, "[x] old line\r\n");
    await watcher.poll();

    await fs.appendFile(file, "[x] SSGL: UI mode (7->4)\r\n[x] SSGL: UI mode (4->7)\r\n");
    await watcher.poll();
    await watcher.poll();

    expect(events).toEqual([
      { type: "uiMode", bigPicture: true },
      { type: "uiMode", bigPicture: false },
    ]);
  });

  it("reports an app start only once however many lines it logs", async () => {
    await fs.writeFile(file, "");
    await watcher.poll();

    await fs.appendFile(
      file,
      "[x] AppID 1 adding PID 2 as a tracked process\r\n[x] AppID 1 adding PID 3 as a tracked process\r\n",
    );
    await watcher.poll();

    expect(events).toEqual([{ type: "apps", stoppedAppIds: [] }]);
  });

  it("collects the apps that stopped", async () => {
    await fs.writeFile(file, "");
    await watcher.poll();

    await fs.appendFile(
      file,
      "[x] AppID 1 no longer tracking PID 2, exit code 0\r\n[x] Remove 1 from running list\r\n[x] Remove 7 from running list\r\n",
    );
    await watcher.poll();

    expect(events).toEqual([{ type: "apps", stoppedAppIds: ["1", "7"] }]);
  });

  it("waits for a line to be complete", async () => {
    await fs.writeFile(file, "");
    await watcher.poll();

    await fs.appendFile(file, "[x] SSGL: UI mo");
    await watcher.poll();
    expect(events).toEqual([]);

    await fs.appendFile(file, "de (7->4)\r\n");
    await watcher.poll();
    expect(events).toEqual([{ type: "uiMode", bigPicture: true }]);
  });

  it("starts over when the log is rotated", async () => {
    await fs.writeFile(file, "[x] a long line that makes the old log bigger than the new one\r\n");
    await watcher.poll();

    await fs.writeFile(file, "[x] SSGL: UI mode (0->4)\r\n");
    await watcher.poll();

    expect(events).toEqual([{ type: "uiMode", bigPicture: true }]);
  });

  it("copes with a missing log", async () => {
    await expect(watcher.poll()).resolves.toBeUndefined();
    expect(events).toEqual([]);

    // Created later: nothing in it is older than the watcher.
    await fs.writeFile(file, "[x] SSGL: UI mode (7->4)\r\n");
    await watcher.poll();
    expect(events).toEqual([]);
  });
});

describe("readBigPictureState", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "superior-steam-log-"));
    file = path.join(dir, "gameprocess_log.txt");
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("goes by the last UI mode logged", async () => {
    await fs.writeFile(
      file,
      "[x] SSGL: UI mode (0->7)\r\n[x] SSGL: UI mode (7->4)\r\n[x] SSGL: persona state flags\r\n",
    );
    await expect(readBigPictureState(file)).resolves.toBe(true);

    await fs.appendFile(file, "[x] SSGL: UI mode (4->7)\r\n");
    await expect(readBigPictureState(file)).resolves.toBe(false);
  });

  it("finds a UI mode logged long ago", async () => {
    const filler = "[x] SSGL: persona state flags\r\n".repeat(4000); // > 64 KiB
    await fs.writeFile(file, "[x] SSGL: UI mode (7->4)\r\n" + filler);

    await expect(readBigPictureState(file)).resolves.toBe(true);
  });

  it("is false without a log or a UI mode", async () => {
    await expect(readBigPictureState(file)).resolves.toBe(false);

    await fs.writeFile(file, "[x] SSGL: persona state flags\r\n");
    await expect(readBigPictureState(file)).resolves.toBe(false);
  });
});
