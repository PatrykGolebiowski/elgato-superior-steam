import { describe, it, expect } from "vitest";
import {
  closeProcess,
  closeProcessesByImage,
  isProcessRunning,
  parseRegExport,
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

describe("closeProcess", () => {
  it("returns false for a process that does not exist", async () => {
    // Process IDs are multiples of four.
    await expect(closeProcess(4294967291)).resolves.toBe(false);
  });
});

describe("closeProcessesByImage", () => {
  it("returns false for a program that is not running", async () => {
    await expect(closeProcessesByImage("superior-steam-no-such-program.exe")).resolves.toBe(false);
  });

  it("never takes a pattern or a path", async () => {
    for (const name of ["*.exe", "C:\\Game\\Game.exe", "Game", 'a".exe']) {
      await expect(closeProcessesByImage(name)).resolves.toBe(false);
    }
  });
});
