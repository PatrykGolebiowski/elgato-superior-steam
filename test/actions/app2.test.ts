import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { KeyDownEvent, KeyUpEvent } from "@elgato/streamdeck";

const keys = vi.hoisted(() => [] as unknown[]);
const steam = vi.hoisted(() => ({ runningAppId: 0, calls: [] as string[] }));

vi.mock("@elgato/streamdeck", () => ({
  default: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
  action: () => (target: unknown) => target,
  SingletonAction: class {
    get actions(): unknown[] {
      return keys;
    }
  },
}));

vi.mock("../../src/services/steam-singleton", () => {
  const instance = {
    getRunningAppId: async () => steam.runningAppId,
    getAppIconBase64: async () => "data:image/png;base64,icon",
    launchApp: async (id: string, params?: string) => void steam.calls.push(`launch ${id} ${params}`),
    openAppStore: async (id: string) => void steam.calls.push(`store ${id}`),
    closeApp: async (id: string) => steam.calls.push(`close ${id}`) > 0,
  };
  return {
    getSteam: async () => instance,
    tryGetSteam: async () => instance,
    reloadSteam: async () => instance,
    getSteamRunning: () => true,
  };
});

import { App2 } from "../../src/actions/app2";

let settings: { id: string; name: string; [gesture: string]: unknown };
let app: App2;

const key = {
  id: "key",
  isKey: () => true,
  getSettings: async () => settings,
  setImage: async () => undefined,
  showAlert: async () => void steam.calls.push("alert"),
};

const down = () => app.onKeyDown({ action: key, payload: { settings } } as unknown as KeyDownEvent<typeof settings>);
const up = () => app.onKeyUp({ action: key, payload: { settings } } as unknown as KeyUpEvent<typeof settings>);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function run(appId: number): Promise<void> {
  steam.runningAppId = appId;
  await app.checkRunningApp();
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(steam, { runningAppId: 0, calls: [] });
  keys.splice(0, keys.length, key);
  settings = { id: "1", name: "Game", press: { params: "-windowed" } };
  app = new App2();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

it("launches at once when the key can do nothing else", async () => {
  await down();
  expect(steam.calls).toEqual(["launch 1 -windowed"]);

  await wait(3000);
  await up();
  expect(steam.calls).toHaveLength(1);
});

it("tells a press from a double press", async () => {
  settings.doublePress = { action: "store" };

  await down();
  await up();
  expect(steam.calls).toEqual([]);
  await wait(400);
  expect(steam.calls).toEqual(["launch 1 -windowed"]);

  await down();
  await up();
  await wait(100);
  await down();
  await up();
  await wait(1000);
  expect(steam.calls).toEqual(["launch 1 -windowed", "store 1"]);
});

it("closes the running app when its key is held for two seconds", async () => {
  await run(1);
  await down();
  await wait(1900);
  expect(steam.calls).toEqual([]);

  await wait(200);
  await up();
  await wait(1000);
  expect(steam.calls).toEqual(["close 1"]);
});

it("does nothing when the key is let go of with the ring showing", async () => {
  await run(1);
  await down();
  await wait(1000);
  await up();
  await wait(3000);

  expect(steam.calls).toEqual([]);
});

it("does anything else after half a second", async () => {
  settings.hold = { action: "store" };
  await down();
  await wait(600);
  expect(steam.calls).toEqual(["store 1"]);

  await up();
  await wait(1000);
  expect(steam.calls).toHaveLength(1);
});
