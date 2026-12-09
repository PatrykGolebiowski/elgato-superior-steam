import { describe, expect, it } from "vitest";

import { describeHotkey, parseSteamHotkey } from "../../src/services/keyboard";

describe("parseSteamHotkey", () => {
  it("reads a hotkey as Steam names it", () => {
    expect(parseSteamHotkey("Ctrl KEY_F11")).toEqual({ keys: [0x11, 0x7a] });
    expect(parseSteamHotkey("Ctrl+Shift+KEY_R")).toEqual({ keys: [0x11, 0x10, 0x52] });
    expect(parseSteamHotkey("Alt KEY_PAD_5")).toEqual({ keys: [0x12, 0x65] });
    expect(parseSteamHotkey("KEY_INSERT")).toEqual({ keys: [0x2d] });
  });

  it("reads a hotkey stored as several values", () => {
    expect(parseSteamHotkey({ key: "KEY_F9", ctrl_key: "1", alt_key: "0", shift_key: "1" })).toEqual({
      keys: [0x11, 0x10, 0x78],
    });
  });

  it("is null for no hotkey and undefined for something unknown", () => {
    expect(parseSteamHotkey("None")).toBeNull();
    expect(parseSteamHotkey("Ctrl KEY_SOMETHING")).toBeUndefined();
    expect(parseSteamHotkey("")).toBeUndefined();
    expect(parseSteamHotkey(undefined)).toBeUndefined();
  });
});

it("describes a hotkey", () => {
  expect(describeHotkey({ keys: [0x11, 0x7a] })).toBe("Ctrl+F11");
});
