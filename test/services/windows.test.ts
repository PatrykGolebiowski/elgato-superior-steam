import { describe, it, expect } from "vitest";
import {
  getWindowTitles,
  isProcessRunning,
  parseRegExport,
  parseWindowTitles,
  readRegistryKey,
} from "../../src/services/windows";

describe("parseRegExport", () => {
  const sample = [
    "\uFEFFWindows Registry Editor Version 5.00",
    "",
    "[HKEY_CURRENT_USER\\Software\\Valve\\Steam]",
    '"SteamExe"="c:/program files (x86)/steam/steam.exe"',
    '"SteamPath"="d:\\\\gry\\\\stęam"',
    '"Quoted"="say \\"hi\\""',
    '"RunningAppID"=dword:000002da',
    '"Binary"=hex:01,02,03',
    '@="default value"',
    "",
    "[HKEY_CURRENT_USER\\Software\\Valve\\Steam\\ActiveProcess]",
    '"pid"=dword:0000818c',
    '"SteamExe"="should be ignored"',
    "",
  ].join("\r\n");

  it("reads string and dword values of the first key", () => {
    expect(parseRegExport(sample)).toEqual({
      SteamExe: "c:/program files (x86)/steam/steam.exe",
      SteamPath: "d:\\gry\\stęam",
      Quoted: 'say "hi"',
      RunningAppID: 730,
    });
  });

  it("returns an empty object for empty input", () => {
    expect(parseRegExport("")).toEqual({});
  });
});

describe("readRegistryKey", () => {
  it("reads an existing key", async () => {
    const values = await readRegistryKey("HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion");

    expect(values).not.toBeNull();
    expect(values?.SystemRoot).toBeTypeOf("string");
  });

  it("resolves to null for a missing key", async () => {
    await expect(readRegistryKey("HKCU\\Software\\NonExistent\\Test\\12345")).resolves.toBeNull();
  });
});

describe("isProcessRunning", () => {
  it("finds a process that is always running", async () => {
    await expect(isProcessRunning("svchost.exe")).resolves.toBe(true);
  });

  it("returns false for a process that does not exist", async () => {
    await expect(isProcessRunning("nonexistent-test-process-12345.exe")).resolves.toBe(false);
  });
});

describe("parseWindowTitles", () => {
  it("reads the title column of each row", () => {
    const stdout = [
      "",
      '"steamwebhelper.exe","14892","Console","1","174 564 K","Running","PC\\User","0:00:26","Steam Big Picture Mode"',
      '"steamwebhelper.exe","15020","Console","1","14 156 K","Unknown","PC\\User","0:00:00","N/A"',
      '"steam.exe","14628","Console","1","90 000 K","Running","PC\\User","0:00:05","Friends","List"',
      "",
    ].join("\r\n");

    expect(parseWindowTitles(stdout)).toEqual(["Steam Big Picture Mode", "N/A", 'Friends","List']);
  });

  it("ignores the localized 'no tasks' message", () => {
    expect(parseWindowTitles("INFO: No tasks are running which match the specified criteria.\r\n")).toEqual([]);
  });
});

describe("getWindowTitles", () => {
  it("returns a title per matching process", async () => {
    const titles = await getWindowTitles("svchost.exe");
    expect(titles.length).toBeGreaterThan(0);
  });

  it("returns an empty list when nothing matches", async () => {
    await expect(getWindowTitles("nonexistent-test-process-12345.exe")).resolves.toEqual([]);
  });
});
