import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { afterAll, describe, expect, it } from "vitest";

import {
  fromRunningListId,
  isShortcutId,
  parseBinaryVdf,
  parseShortcuts,
  readShortcuts,
  runningListId,
  shortcutGameId,
} from "../../src/services/steam-shortcuts";

// Binary VDF, built the way Steam writes it.
const str = (key: string, value: string) => Buffer.concat([Buffer.from([1]), Buffer.from(`${key}\0${value}\0`)]);
const int = (key: string, value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(value);
  return Buffer.concat([Buffer.from([2]), Buffer.from(`${key}\0`), bytes]);
};
const map = (key: string, ...entries: Buffer[]) =>
  Buffer.concat([Buffer.from([0]), Buffer.from(`${key}\0`), ...entries, Buffer.from([8])]);
const file = (...shortcuts: Buffer[]) => Buffer.concat([map("shortcuts", ...shortcuts), Buffer.from([8])]);

// Rocket League as Steam stored it on the PC this was written on.
const rocketLeague = map(
  "0",
  int("appid", 0x9b210d1f | 0),
  str("AppName", "Rocket League"),
  str("Exe", '"C:\\Program Files\\Epic Games\\rocketleague\\Binaries\\Win64\\RocketLeague.exe"'),
  str("StartDir", "C:\\Program Files\\Epic Games\\rocketleague\\Binaries\\Win64\\"),
  str("icon", ""),
  int("IsHidden", 0),
  int("LastPlayTime", 1796057785),
  map("tags"),
);

describe("parseBinaryVdf", () => {
  it("reads nested maps, strings and numbers", () => {
    expect(parseBinaryVdf(file(rocketLeague))).toMatchObject({
      shortcuts: { "0": { AppName: "Rocket League", IsHidden: 0, tags: {} } },
    });
  });
});

describe("parseShortcuts", () => {
  it("lists the shortcuts with the ID Steam launches them by", () => {
    expect(parseShortcuts(file(rocketLeague))).toEqual([
      {
        gameId: "11178230176938983424",
        appId: 0x9b210d1f,
        name: "Rocket League",
        exe: "C:\\Program Files\\Epic Games\\rocketleague\\Binaries\\Win64\\RocketLeague.exe",
        icon: "",
      },
    ]);
  });

  it("works out the ID of a shortcut from before Steam stored one", () => {
    const old = map("0", str("appname", "Game"), str("exe", '"C:\\Game.exe"'));
    const [shortcut] = parseShortcuts(file(old));
    expect(shortcut.name).toBe("Game");
    expect(shortcut.appId).toBeGreaterThanOrEqual(0x80000000);
    expect(shortcut.gameId).toBe(shortcutGameId(shortcut.appId));
  });

  it("skips entries without a name or a program", () => {
    expect(parseShortcuts(file(map("0", str("AppName", "Nothing"))))).toEqual([]);
    expect(parseShortcuts(Buffer.from([8]))).toEqual([]);
  });
});

describe("IDs", () => {
  it("tells a shortcut's game ID from a Steam app ID", () => {
    expect(isShortcutId("11178230176938983424")).toBe(true);
    expect(isShortcutId("730")).toBe(false);
    expect(isShortcutId("4294967295")).toBe(false);
    expect(isShortcutId("")).toBe(false);
  });

  it("converts between the game ID and the ID in Steam's running list", () => {
    expect(runningListId("11178230176938983424")).toBe("-1692332769");
    expect(fromRunningListId("-1692332769")).toBe("11178230176938983424");
    expect(runningListId("730")).toBe("730");
    expect(fromRunningListId("730")).toBe("730");
  });
});

describe("readShortcuts", () => {
  const steam = mkdtempSync(path.join(os.tmpdir(), "superior-steam-shortcuts-"));
  afterAll(() => rmSync(steam, { recursive: true, force: true }));

  it("reads every account's shortcuts, each one once", async () => {
    for (const account of ["1", "2", "3"])
      mkdirSync(path.join(steam, "userdata", account, "config"), { recursive: true });
    const other = map("1", int("appid", 0x80000001 | 0), str("AppName", "Other"), str("Exe", "C:\\Other.exe"));
    writeFileSync(path.join(steam, "userdata", "1", "config", "shortcuts.vdf"), file(rocketLeague));
    writeFileSync(path.join(steam, "userdata", "2", "config", "shortcuts.vdf"), file(rocketLeague, other));

    const names = (await readShortcuts(steam)).map((shortcut) => shortcut.name);
    expect(names.sort()).toEqual(["Other", "Rocket League"]);
  });

  it("is empty without Steam's user data", async () => {
    expect(await readShortcuts(path.join(steam, "missing"))).toEqual([]);
  });
});
