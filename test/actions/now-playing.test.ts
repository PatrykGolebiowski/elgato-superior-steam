import { mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WillAppearEvent, WillDisappearEvent } from "@elgato/streamdeck";

const infobars = vi.hoisted(() => [] as unknown[]);
const steam = vi.hoisted(() => ({
  running: true,
  appId: 0,
  updates: new Map<string, string>(),
  progress: null as number | null,
  log: "",
}));

vi.mock("@elgato/streamdeck", () => ({
  default: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
  action: () => (target: unknown) => target,
  SingletonAction: class {
    get actions(): unknown[] {
      return infobars;
    }
  },
}));

vi.mock("../../src/services/steam-singleton", () => {
  const names: Record<string, string> = { "1": "First Game", "2": "Second Game" };
  const instance = {
    getRunningAppId: async () => String(steam.appId),
    getUpdateStates: async () => ({ states: steam.updates, depotChunks: new Map() }),
    getDownloadProgress: async () => steam.progress,
    getAppById: (id: string) => (names[id] ? { name: names[id] } : undefined),
    getAppIconBase64: async () => null,
    getProcessLogPath: () => steam.log,
    getConnectionLogPath: () => `${steam.log}.missing`,
    getActiveAccountId: async () => 7,
    getInstalledApps: () => [{ id: 1 }, { id: 2 }],
    getShortcuts: () => [],
  };
  return {
    tryGetSteam: async () => instance,
    reloadSteam: async () => instance,
    getSteamRunning: () => steam.running,
  };
});

import { NowPlaying } from "../../src/actions/now-playing";

const dir = mkdtempSync(path.join(os.tmpdir(), "superior-steam-playing-"));
let layout: string;
let shown: Record<string, unknown>;
let sent: number;
let status: string | undefined;
let fetchMock: ReturnType<typeof vi.fn>;
let nowPlaying: NowPlaying;

const infobar = {
  id: "infobar",
  isNeoInfobar: () => true,
  setFeedbackLayout: async (path: string) => {
    layout = path;
    shown = {};
  },
  setFeedback: async (feedback: object) => {
    sent++;
    Object.assign(shown, feedback);
  },
};

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 5, 21, 47, 0) });
  const log = path.join(dir, "gameprocess_log.txt");
  Object.assign(steam, { running: true, appId: 0, updates: new Map(), progress: null, log });
  writeFileSync(log, "");
  fetchMock = vi.fn(async () => Response.json({ in_game: { logo: "/apps/1/x.jpg", rich_presence: status } }));
  vi.stubGlobal("fetch", fetchMock);
  status = undefined;
  infobars.splice(0, infobars.length, infobar);
  sent = 0;

  nowPlaying = new NowPlaying();
  await nowPlaying.onWillAppear({ action: infobar } as unknown as WillAppearEvent);
});

afterEach(() => {
  nowPlaying.onWillDisappear({ action: infobar } as unknown as WillDisappearEvent);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("shows the game and counts the session, then the game as played last", async () => {
  expect(layout).toBe("layouts/clock.json");

  steam.appId = 1;
  await nowPlaying.update();
  expect(layout).toBe("layouts/playing.json");
  expect(shown).toMatchObject({ name: "First Game", session: "0 min" });

  await vi.advanceTimersByTimeAsync(84 * 60000);
  expect(shown).toMatchObject({ session: "1h 24m" });

  steam.appId = 0;
  writeFileSync(steam.log, "[2026-12-05 23:11:00] Remove 1 from running list\n");
  await nowPlaying.update();
  expect(layout).toBe("layouts/last-played.json");
  expect(shown).toMatchObject({ name: "First Game", ago: "Last played just now" });

  await vi.advanceTimersByTimeAsync(3 * 3600000);
  expect(shown).toMatchObject({ ago: "Last played 3h ago" });
});

it("follows what the player does in the game", async () => {
  status = "Main Menu";
  steam.appId = 1;
  await nowPlaying.update();
  expect(shown).toMatchObject({ status: "" });

  await vi.advanceTimersByTimeAsync(2000);
  expect(shown).toMatchObject({ status: "Main Menu" });

  // Kept when Steam reports something else, and while it cannot be read.
  await nowPlaying.update();
  fetchMock.mockRejectedValueOnce(new Error("offline"));
  await vi.advanceTimersByTimeAsync(10000);
  expect(shown).toMatchObject({ status: "Main Menu" });
  expect(fetchMock).toHaveBeenCalledTimes(2);

  status = undefined;
  await vi.advanceTimersByTimeAsync(11000);
  expect(shown).toMatchObject({ status: "" });

  steam.appId = 0;
  await nowPlaying.update();
  fetchMock.mockClear();
  await vi.advanceTimersByTimeAsync(30000);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("follows a download and keeps its progress while Steam installs it", async () => {
  steam.updates = new Map([
    ["228980", "updating"], // no app to the user
    ["2", "updating"],
  ]);
  steam.progress = 0.5;
  await nowPlaying.update();
  expect(layout).toBe("layouts/downloading.json");
  expect(shown).toMatchObject({ name: "Second Game", percent: "50%", bar: 50 });

  steam.progress = 0.639;
  await vi.advanceTimersByTimeAsync(1000);
  expect(shown).toMatchObject({ percent: "63%", bar: 63 });

  steam.progress = null;
  await vi.advanceTimersByTimeAsync(1000);
  expect(shown).toMatchObject({ percent: "63%" });
});

it("prefers the game being played over a download", async () => {
  steam.appId = 1;
  steam.updates = new Map([["2", "updating"]]);
  await nowPlaying.update();
  expect(shown).toMatchObject({ name: "First Game" });
});

it("only shows a clock while Steam is off", async () => {
  steam.appId = 1;
  steam.running = false;
  await nowPlaying.update();
  expect(layout).toBe("layouts/clock.json");
});

it("sends nothing while nothing changes", async () => {
  const before = sent;
  await vi.advanceTimersByTimeAsync(30000);
  expect(sent).toBe(before);

  await vi.advanceTimersByTimeAsync(31000);
  expect(sent).toBe(before + 1);
});
