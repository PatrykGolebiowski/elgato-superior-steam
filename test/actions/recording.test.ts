import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { KeyDownEvent, KeyUpEvent } from "@elgato/streamdeck";

const keys = vi.hoisted(() => [] as unknown[]);
const steam = vi.hoisted(() => ({
  runningAppId: "0",
  pressed: [] as number[][],
  opened: [] as string[],
  hotkeys: {
    toggle: { keys: [0x11, 0x7a] } as { keys: number[] } | null,
    marker: { keys: [0x11, 0x7b] } as { keys: number[] } | null,
    instantClip: null as { keys: number[] } | null,
  },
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

vi.mock("../../src/services/keyboard", () => ({
  pressHotkey: async (hotkey: { keys: number[] }) => void steam.pressed.push(hotkey.keys),
  prepareKeyboard: () => undefined,
}));

vi.mock("../../src/services/steam-singleton", () => {
  const instance = {
    getRunningAppId: async () => steam.runningAppId,
    getRecordingHotkeys: async () => steam.hotkeys,
    getStreamingLogPath: () => "missing.txt",
    openRecording: async (id: string) => void steam.opened.push(`recording ${id}`),
    openMedia: async () => void steam.opened.push("media"),
  };
  return {
    getSteam: async () => instance,
    tryGetSteam: async () => instance,
    getSteamRunning: () => true,
  };
});

import { Recording } from "../../src/actions/recording";

type Settings = Parameters<Recording["onKeyDown"]>[0]["payload"]["settings"];

let settings: Settings;
let images: string[];
let alerts: number;
let recording: Recording;

const key = {
  id: "key",
  isKey: () => true,
  setImage: async (image: string) => void images.push(image),
  showAlert: async () => void alerts++,
};
const event = () => ({ action: key, payload: { settings } }) as unknown;
const press = () => recording.onKeyDown(event() as KeyDownEvent<Settings>);
const release = () => recording.onKeyUp(event() as KeyUpEvent<Settings>);
const tap = async () => {
  await press();
  await release();
};
const shown = () => Buffer.from(images.at(-1)!.split(",")[1], "base64").toString();

const log = (...lines: string[]) => recording.logged(lines.map((line) => `[2026-12-06 16:08:23][1.0] ${line}`));
const gameRecorded = () =>
  log(
    "Starting new game recording session for 632360",
    "Game Recording - Recording Started [recording=bg_632360_20261206_150823]",
  );

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(steam, { runningAppId: "0", pressed: [], opened: [] });
  steam.hotkeys = { toggle: { keys: [0x11, 0x7a] }, marker: { keys: [0x11, 0x7b] }, instantClip: null };
  settings = {};
  keys.splice(0, keys.length, key);
  images = [];
  alerts = 0;
  recording = new Recording();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

it("starts a clip with Steam's hotkey, counts its time and shows it saved", async () => {
  await gameRecorded();
  expect(shown()).toContain("#e53935"); // recording in the background

  await tap();
  await vi.advanceTimersByTimeAsync(400); // waits for a double press
  expect(steam.pressed).toEqual([[0x11, 0x7a]]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(shown()).toMatch(/0:0[45]/);

  await tap();
  await vi.advanceTimersByTimeAsync(400);
  expect(steam.pressed).toHaveLength(2);
  await log("Attempting to save a clip to clip_632360_20261206_150915 from background", "   ...save successful");
  expect(shown()).toContain("Saved");

  await vi.advanceTimersByTimeAsync(3000);
  expect(shown()).not.toContain("Saved");
  expect(shown()).not.toMatch(/\d:\d\d/);
});

it("adds a marker on a double press", async () => {
  await gameRecorded();
  await tap();
  await vi.advanceTimersByTimeAsync(100);
  await tap();

  expect(steam.pressed).toEqual([[0x11, 0x7b]]);
  expect(shown()).toContain("Marker");
});

it("opens the game's recording when held", async () => {
  await gameRecorded();
  await press();
  await vi.advanceTimersByTimeAsync(600);
  await release();
  await vi.advanceTimersByTimeAsync(1000);

  expect(steam.opened).toEqual(["recording 632360"]);
  expect(steam.pressed).toEqual([]);
});

it("does nothing but alert while no game is played", async () => {
  settings = { doublePress: { action: "none" }, hold: { action: "none" } };
  await press();

  expect(steam.pressed).toEqual([]);
  expect(alerts).toBe(1);
});

it("alerts when Steam has no hotkey for an instant clip", async () => {
  await gameRecorded();
  settings = { press: { action: "instantClip" }, doublePress: { action: "none" }, hold: { action: "none" } };
  await press();
  expect(alerts).toBe(1);

  steam.hotkeys.instantClip = { keys: [0x11, 0x78] };
  await press();
  expect(steam.pressed).toEqual([[0x11, 0x78]]);
});

it("shows a game Steam does not record", async () => {
  await log("Game Recording - would start recording game 632360, but recording for this game is disabled");
  expect(shown()).toContain("M20 52L52 20");
});
