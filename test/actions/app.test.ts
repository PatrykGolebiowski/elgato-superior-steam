import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { KeyDownEvent, KeyUpEvent, WillAppearEvent } from "@elgato/streamdeck";

const keys = vi.hoisted(() => [] as unknown[]);
const steam = vi.hoisted(() => ({
  runningAppId: 0 as number | string,
  closes: true,
  launched: [] as string[],
  closed: [] as string[],
  opened: [] as string[],
  installed: [] as string[],
  states: new Map<string, string>(),
  playable: true,
}));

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
    getRunningAppId: async () => String(steam.runningAppId),
    getAppIconBase64: async () => "data:image/png;base64,icon",
    launchApp: async (id: string) => void steam.launched.push(id),
    openAppNews: async (id: string) => void steam.opened.push(`news ${id}`),
    openAppStore: async (id: string) => void steam.opened.push(id),
    getDownloadProgress: async () => null,
    getUpdateStates: async () => ({ states: steam.states, depotChunks: new Map() }),
    installApp: async (id: string) => void steam.installed.push(id),
    isShortcutPlayable: async () => steam.playable,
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

type Settings = Parameters<App["onWillAppear"]>[0]["payload"]["settings"];

let settings: Settings;
let images: string[];
let alerts: number;
let app: App;

const key = {
  id: "key",
  isKey: () => true,
  getSettings: async () => settings,
  setImage: async (image: string) => void images.push(image),
  setSettings: async (saved: Settings) => void (settings = saved),
  showAlert: async () => void alerts++,
};

const event = () => ({ action: key, payload: { settings } }) as unknown;
const press = () => app.onKeyDown(event() as KeyDownEvent<Settings>);
const release = () => app.onKeyUp(event() as KeyUpEvent<Settings>);
const appear = () => app.onWillAppear(event() as WillAppearEvent<Settings>);

beforeEach(async () => {
  vi.useFakeTimers();
  Object.assign(steam, {
    runningAppId: 1,
    closes: true,
    launched: [],
    closed: [],
    opened: [],
    installed: [],
    states: new Map([["1", "none"]]),
    playable: true,
  });
  settings = { id: "1", name: "Game", doublePress: { action: "none" } };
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

it("tells a press from a double press", async () => {
  delete settings.doublePress; // opens the news by default

  await press();
  await release();
  expect(steam.launched).toEqual([]);
  await vi.advanceTimersByTimeAsync(400);
  expect(steam.launched).toEqual(["1"]);

  await press();
  await release();
  await vi.advanceTimersByTimeAsync(100);
  await press();
  await release();
  await vi.advanceTimersByTimeAsync(1000);
  expect(steam.launched).toEqual(["1"]);
  expect(steam.opened).toEqual(["news 1"]);
});

it("does any other hold action after half a second", async () => {
  settings.hold = { action: "store" };
  await press();
  await vi.advanceTimersByTimeAsync(600);
  expect(steam.opened).toEqual(["1"]);

  await release();
  await vi.advanceTimersByTimeAsync(1000);
  expect(steam.opened).toHaveLength(1);
  expect(steam.launched).toEqual([]);
});

it("keeps what a key set up before gestures did", async () => {
  settings = { id: "1", name: "Game", params: "-windowed", accountName: "other" } as Settings;
  await appear();
  expect(settings).toEqual({ id: "1", name: "Game", press: { params: "-windowed", accountName: "other" } });

  settings = { id: "1", name: "Game", actionMode: "store" } as Settings;
  await appear();
  expect(settings).toEqual({
    id: "1",
    name: "Game",
    press: { action: "store" },
    doublePress: { action: "none" },
    hold: { action: "none" },
  });

  await press();
  expect(steam.opened).toEqual(["1"]);
});

it("launches a non-Steam game at once, as Steam has no pages for one", async () => {
  const gameId = "11178230176938983424";
  settings = { id: gameId, name: "Rocket League" }; // double press: news, by default
  steam.runningAppId = 0;
  await app.checkRunningApp();

  await press();
  expect(steam.launched).toEqual([gameId]);
  await release();
  await vi.advanceTimersByTimeAsync(1000);
  expect(steam.opened).toEqual([]);

  steam.runningAppId = gameId;
  await app.checkRunningApp();
  await press();
  await vi.advanceTimersByTimeAsync(2100);
  expect(steam.closed).toEqual([gameId]);
});

it("crosses out an app Steam has not installed, and opens its install dialog on a press", async () => {
  steam.runningAppId = 0;
  steam.states = new Map([["2", "none"]]); // only another app is installed
  await appear();
  await app.refresh(true);

  expect(images.at(-1)).toContain("image/svg+xml");
  await press();
  expect(steam.installed).toEqual(["1"]);
  expect(steam.launched).toEqual([]);
});

it("brings an app back once Steam installs it again", async () => {
  steam.runningAppId = 0;
  steam.states = new Map([["1", "uninstalled"]]);
  await appear();
  await app.refresh(true);
  expect(images.at(-1)).toContain("image/svg+xml");

  await app.updateStatesChanged(new Map([["1", "none"]]), false);
  expect(images.at(-1)).toBe("data:image/png;base64,icon");
  await press();
  expect(steam.launched).toEqual(["1"]);
});

it("does not take apps to be uninstalled before Steam's states were read", async () => {
  steam.runningAppId = 0;
  steam.states = new Map();
  await app.checkRunningApp(true);
  await appear();

  expect(images.at(-1)).toBe("data:image/png;base64,icon");
});

it("crosses out a non-Steam game that cannot be started any more, and alerts on a press", async () => {
  const gameId = "11178230176938983424";
  settings = { id: gameId, name: "Rocket League", doublePress: { action: "none" } };
  steam.runningAppId = 0;
  steam.playable = false;
  await appear();

  expect(images.at(-1)).toContain("image/svg+xml");
  await press();
  expect(steam.launched).toEqual([]);
  expect(alerts).toBe(1);
});
