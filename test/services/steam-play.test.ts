import { describe, expect, it } from "vitest";

import {
  parseLastPlayed,
  parseRunningApps,
  parseSessionStart,
  parseSignIns,
  parseTrackedPids,
} from "../../src/services/steam-play";

const start = '[2026-12-04 15:47:51] AppID 632360 adding PID 29864 as a tracked process ""C:\\Games\\Game.exe""';
const child = "[2026-12-04 15:48:30] AppID 632360 adding PID 23560 as a tracked process";
const stop = "[2026-12-04 16:21:28] Remove 632360 from running list";

describe("parseSessionStart", () => {
  it("is when the first process of the session started", () => {
    expect(parseSessionStart([start, child].join("\r\n"), "632360")).toEqual(new Date(2026, 11, 4, 15, 47, 51));
  });

  it("starts over after the app stopped or the client was restarted", () => {
    const again = start.replace("15:47:51", "17:00:00");
    const client = "[2026-12-04 16:33:29] Client version: 1794536281";

    for (const end of [stop, client]) {
      expect(parseSessionStart([start, end].join("\n"), "632360")).toBeNull();
      expect(parseSessionStart([start, end, again].join("\n"), "632360")).toEqual(new Date(2026, 11, 4, 17, 0, 0));
    }
  });

  it("only looks at the given app", () => {
    expect(parseSessionStart(start, "63236")).toBeNull();
    expect(parseSessionStart([start, stop.replace("632360", "730")].join("\n"), "632360")).not.toBeNull();
  });
});

describe("parseTrackedPids", () => {
  it("lists the app's processes that are still tracked", () => {
    const gone = "[2026-12-04 15:49:00] AppID 632360 no longer tracking PID 23560, exit code 0";
    const other = start.replace("632360", "730").replace("29864", "5");

    expect(parseTrackedPids([start, child, other].join("\r\n"), "632360")).toEqual([29864, 23560]);
    expect(parseTrackedPids([start, child, gone].join("\n"), "632360")).toEqual([29864]);
  });

  it("is empty after the app stopped or the client was restarted", () => {
    for (const end of [stop, "[2026-12-04 16:33:29] Client version: 1794536281"]) {
      expect(parseTrackedPids([start, child, end].join("\n"), "632360")).toEqual([]);
    }
  });
});

describe("parseLastPlayed", () => {
  const log = ["632360", "730", "999"].map((appId) => stop.replace("632360", appId)).join("\n");

  it("picks the last of the given apps that stopped", () => {
    expect(parseLastPlayed(log, new Set(["632360", "730", "10"]))).toEqual({
      appId: "730",
      at: new Date(2026, 11, 4, 16, 21, 28),
    });
  });

  it("only counts what the signed-in account played", () => {
    const signIn = (time: string, id: number) =>
      `[2026-12-04 ${time}] [Logged Off, 0, 0] [U:1:${id}] CCMInterface::SetSteamID( [U:1:${id}] )`;
    const played = (time: string, appId: string) => `[2026-12-04 ${time}] Remove ${appId} from running list`;
    const apps = new Set(["1", "2", "3"]);
    const log = [played("09:00:00", "1"), played("11:00:00", "2"), played("13:00:00", "3")].join("\n");
    const connection = [signIn("10:00:00", 7), signIn("12:00:00", 0), signIn("12:00:01", 8)];

    expect(parseLastPlayed(log, apps, parseSignIns(connection.join("\r\n")))?.appId).toBe("3");
    connection.push(signIn("14:00:00", 7));
    expect(parseLastPlayed(log, apps, parseSignIns(connection.join("\r\n")))?.appId).toBe("2");
    // Played before the connection log begins: by anyone.
    connection.push(signIn("15:00:00", 9));
    expect(parseLastPlayed(log, apps, parseSignIns(connection.join("\r\n")))?.appId).toBe("1");
  });

  it("is null when none was played", () => {
    expect(parseLastPlayed(log, new Set(["10"]))).toBeNull();
  });
});

describe("non-Steam games", () => {
  const gameId = "11178230176938983424";
  const started = `[2026-12-06 15:01:29] AppID ${gameId} adding PID 8580 as a tracked process ""C:/Game.exe""`;
  const ended = `[2026-12-06 15:04:39] AppID ${gameId} no longer tracking PID 8580, exit code 0`;
  const removed = "[2026-12-06 15:04:39] Remove -1692332769 from running list";

  it("are running while Steam tracks a process of theirs", () => {
    expect(parseRunningApps([start, started].join("\n"))).toEqual(new Set(["632360", gameId]));
    expect(parseRunningApps([start, started, ended, removed].join("\n"))).toEqual(new Set(["632360"]));
    expect(parseRunningApps([start, stop].join("\n"))).toEqual(new Set());
    expect(parseRunningApps([started, "[2026-12-06 16:00:00] Client version: 1"].join("\n"))).toEqual(new Set());
  });

  it("end their session when Steam removes them by their signed ID", () => {
    expect(parseSessionStart(started, gameId)).toEqual(new Date(2026, 11, 6, 15, 1, 29));
    expect(parseSessionStart([started, removed].join("\n"), gameId)).toBeNull();
    expect(parseTrackedPids([started, removed].join("\n"), gameId)).toEqual([]);
  });

  it("count as played last", () => {
    expect(parseLastPlayed([stop, removed].join("\n"), new Set(["632360", gameId]))).toEqual({
      appId: gameId,
      at: new Date(2026, 11, 6, 15, 4, 39),
    });
  });
});
