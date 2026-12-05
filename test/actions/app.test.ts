import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { KeyDownEvent, KeyUpEvent } from "@elgato/streamdeck";

const keys = vi.hoisted(() => [] as unknown[]);
const steam = vi.hoisted(() => ({ runningAppId: 0, closes: true, launched: [] as string[], closed: [] as string[] }));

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
    launchApp: async (id: string) => void steam.launched.push(id),
    closeApp: async (id: string) => {
      steam.closed.push(id);
      return steam.closes;
    },
  };
  return {
    getSteam: async () => instance,
    tryGetSteam: async () => instance,
    reloadSteam: async () => instance,
    getSteamRunning: () => true,
  };
});

import { App } from "../../src/actions/app";

const settings = { id: "1", name: "Game" };
let images: string[];
let alerts: number;
let app: App;

const key = {
  id: "key",
  isKey: () => true,
  getSettings: async () => settings,
  setImage: async (image: string) => void images.push(image),
  showAlert: async () => void alerts++,
};

const event = { action: key, payload: { settings } };
const press = () => app.onKeyDown(event as unknown as KeyDownEvent<typeof settings>);
const release = () => app.onKeyUp(event as unknown as KeyUpEvent<typeof settings>);

beforeEach(async () => {
  vi.useFakeTimers();
  Object.assign(steam, { runningAppId: 1, closes: true, launched: [], closed: [] });
  keys.splice(0, keys.length, key);
  images = [];
  alerts = 0;
  app = new App();
  await app.checkRunningApp();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

it("closes the running app once its key was held for two seconds", async () => {
  await press();
  await vi.advanceTimersByTimeAsync(1900);
  expect(steam.closed).toEqual([]);
  expect(images.at(-1)).toContain("image/svg+xml"); // the ring

  await vi.advanceTimersByTimeAsync(200);
  expect(steam.closed).toEqual(["1"]);
  expect(images.at(-1)).toBe("data:image/png;base64,icon");

  await release();
  await vi.advanceTimersByTimeAsync(5000);
  expect(steam.closed).toEqual(["1"]);
  expect(steam.launched).toEqual([]);
  expect(alerts).toBe(0);
});

it("keeps the app open when the key is let go of early", async () => {
  await press();
  await vi.advanceTimersByTimeAsync(1000);
  await release();
  await vi.advanceTimersByTimeAsync(5000);

  expect(steam.closed).toEqual([]);
  expect(steam.launched).toEqual([]);
  expect(images.at(-1)).toBe("data:image/png;base64,icon");
});

it("treats a short press of the running app's key as a launch", async () => {
  await press();
  await vi.advanceTimersByTimeAsync(100);
  await release();
  await vi.advanceTimersByTimeAsync(5000);

  expect(steam.launched).toEqual(["1"]);
  expect(steam.closed).toEqual([]);
});

it("never closes the app when the key is let go of before Steam was read", async () => {
  const pressed = press();
  await release();
  await pressed;
  await vi.advanceTimersByTimeAsync(5000);

  expect(steam.launched).toEqual(["1"]);
  expect(steam.closed).toEqual([]);
});

it("launches an app that is not running right away, however long the key is held", async () => {
  steam.runningAppId = 0;
  await app.checkRunningApp();

  await press();
  expect(steam.launched).toEqual(["1"]);

  await vi.advanceTimersByTimeAsync(3000);
  await release();
  expect(steam.launched).toEqual(["1"]);
  expect(steam.closed).toEqual([]);
});

it("shows an alert when the app could not be asked to close", async () => {
  steam.closes = false;
  await press();
  await vi.advanceTimersByTimeAsync(2100);

  expect(alerts).toBe(1);
});
