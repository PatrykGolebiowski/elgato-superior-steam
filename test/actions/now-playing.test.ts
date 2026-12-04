import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WillAppearEvent, WillDisappearEvent } from "@elgato/streamdeck";

const infobars = vi.hoisted(() => [] as unknown[]);
const steam = vi.hoisted(() => ({
  running: true,
  appId: 0,
  updates: new Map<string, string>(),
  progress: null as number | null,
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
    getRunningAppId: async () => steam.appId,
    getUpdateStates: async () => ({ states: steam.updates, depotChunks: new Map() }),
    getDownloadProgress: async () => steam.progress,
    getAppById: (id: string) => (names[id] ? { name: names[id] } : undefined),
    getAppIconBase64: async () => null,
    getProcessLogPath: () => "missing.txt",
    getInstalledApps: () => [],
  };
  return {
    tryGetSteam: async () => instance,
    reloadSteam: async () => instance,
    getSteamRunning: () => steam.running,
  };
});

import { NowPlaying } from "../../src/actions/now-playing";

let layout: string;
let shown: Record<string, unknown>;
let sent: number;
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
  Object.assign(steam, { running: true, appId: 0, updates: new Map(), progress: null });
  infobars.splice(0, infobars.length, infobar);
  sent = 0;

  nowPlaying = new NowPlaying();
  await nowPlaying.onWillAppear({ action: infobar } as unknown as WillAppearEvent);
});

afterEach(() => {
  nowPlaying.onWillDisappear({ action: infobar } as unknown as WillDisappearEvent);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

it("shows the game and counts the session, then the game as played last", async () => {
  expect(layout).toBe("layouts/clock.json");

  steam.appId = 1;
  await nowPlaying.update();
  expect(layout).toBe("layouts/playing.json");
  expect(shown).toMatchObject({ name: "First Game", session: "0 min" });

  await vi.advanceTimersByTimeAsync(84 * 60000);
  expect(shown).toMatchObject({ session: "1 h 24 min" });

  steam.appId = 0;
  await nowPlaying.update();
  expect(layout).toBe("layouts/last-played.json");
  expect(shown).toMatchObject({ name: "First Game" });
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
