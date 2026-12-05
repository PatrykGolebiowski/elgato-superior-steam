import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Steam } from "../../src/services/steam";

const calls: string[] = [];
let activeAccountId: number;

// Just what launching needs; a real `Steam` reads the local installation.
const steam = Object.assign(Object.create(Steam.prototype) as Steam, {
  protocol: {
    startSteam: async (accountName?: string) => void calls.push(`start ${accountName}`),
    launchApp: async (id: string, params?: string) => void calls.push(`launch ${id} ${params}`),
  },
  isSignedInAs: async () => false,
  getActiveAccountId: async () => activeAccountId,
  getLoggedInUsers: () => [{ accountName: "Other", steamId64: "76561197960265735" }], // account 7
});

beforeEach(() => {
  vi.useFakeTimers();
  calls.length = 0;
  activeAccountId = 1;
});

afterEach(() => {
  vi.useRealTimers();
});

it("launches the app once Steam has signed in as the other account", async () => {
  const launch = steam.launchApp("10", "-windowed", "other");
  await vi.advanceTimersByTimeAsync(20000);
  expect(calls).toEqual(["start other"]);

  activeAccountId = 7;
  await vi.advanceTimersByTimeAsync(1000);
  await launch;
  expect(calls).toEqual(["start other", "launch 10 -windowed"]);
});

it("gives way to what was asked of Steam later", async () => {
  const launch = steam.launchApp("10", undefined, "other");
  await vi.advanceTimersByTimeAsync(5000);
  await steam.startSteam("third");
  activeAccountId = 7;
  await vi.advanceTimersByTimeAsync(5000);
  await launch;

  expect(calls).toEqual(["start other", "start third"]);
});

it("fails when nobody signs in", async () => {
  const launch = expect(steam.launchApp("10", undefined, "other")).rejects.toThrow("did not sign in");
  await vi.advanceTimersByTimeAsync(200000);
  await launch;

  expect(calls).toEqual(["start other"]);
});
