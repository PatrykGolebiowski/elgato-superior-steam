import { ChildProcessWithoutNullStreams, spawn } from "child_process";
import path from "path";

/**
 * A key combination, as virtual-key codes in the order they are pressed.
 */
export type Hotkey = { keys: number[] };

const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
const VK_MENU = 0x12; // Alt

// Keys that Windows needs flagged as "extended", or they arrive as the numeric keypad.
const EXTENDED_KEYS = new Set([0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2d, 0x2e, 0x6f, 0x90]);

/** Steam's key names (`KEY_F11`, the names of the Source engine) and their virtual-key codes. */
const STEAM_KEYS: Record<string, number> = {
  SPACE: 0x20,
  ENTER: 0x0d,
  BACKSPACE: 0x08,
  TAB: 0x09,
  ESCAPE: 0x1b,
  CAPSLOCK: 0x14,
  NUMLOCK: 0x90,
  SCROLLLOCK: 0x91,
  BREAK: 0x13,
  INSERT: 0x2d,
  DELETE: 0x2e,
  HOME: 0x24,
  END: 0x23,
  PAGEUP: 0x21,
  PAGEDOWN: 0x22,
  UP: 0x26,
  DOWN: 0x28,
  LEFT: 0x25,
  RIGHT: 0x27,
  SEMICOLON: 0xba,
  EQUAL: 0xbb,
  COMMA: 0xbc,
  MINUS: 0xbd,
  PERIOD: 0xbe,
  SLASH: 0xbf,
  BACKQUOTE: 0xc0,
  LBRACKET: 0xdb,
  BACKSLASH: 0xdc,
  RBRACKET: 0xdd,
  APOSTROPHE: 0xde,
  PAD_DIVIDE: 0x6f,
  PAD_MULTIPLY: 0x6a,
  PAD_MINUS: 0x6d,
  PAD_PLUS: 0x6b,
  PAD_DECIMAL: 0x6e,
  PAD_ENTER: 0x0d,
};
for (let i = 1; i <= 24; i++) STEAM_KEYS[`F${i}`] = 0x6f + i;
for (let i = 0; i <= 9; i++) {
  STEAM_KEYS[String(i)] = 0x30 + i;
  STEAM_KEYS[`PAD_${i}`] = 0x60 + i;
}
for (let c = 0x41; c <= 0x5a; c++) STEAM_KEYS[String.fromCharCode(c)] = c;

const MODIFIERS: Record<string, number> = { CTRL: VK_CONTROL, CONTROL: VK_CONTROL, ALT: VK_MENU, SHIFT: VK_SHIFT };

/**
 * A hotkey as Steam names it, e.g. `Ctrl KEY_F11` or `Ctrl+Shift+KEY_R`. Steam stores a
 * changed hotkey in `localconfig.vdf`; as that format is not documented, any text or set of
 * values naming the modifiers and one `KEY_` is taken. Returns `null` for "None" (no
 * hotkey) and `undefined` when nothing in it makes sense.
 */
export function parseSteamHotkey(value: unknown): Hotkey | null | undefined {
  const words: string[] = [];
  const collect = (item: unknown, name = ""): void => {
    if (typeof item === "string" || typeof item === "number") {
      const text = String(item);
      // Fields like "ctrl_key": "1".
      const modifier = Object.keys(MODIFIERS).find((m) => name.toUpperCase().startsWith(m));
      if (modifier && /^(1|true)$/i.test(text)) words.push(modifier);
      else words.push(...text.split(/[\s+,]+/));
    } else if (item && typeof item === "object") {
      for (const [key, child] of Object.entries(item)) collect(child, key);
    }
  };
  collect(value);

  const upper = words.map((word) => word.toUpperCase()).filter(Boolean);
  if (upper.length === 0) return undefined;
  if (upper.every((word) => word === "NONE")) return null;

  const modifiers = [...new Set(upper.filter((word) => word in MODIFIERS).map((word) => MODIFIERS[word]))];
  const key = upper.map((word) => /^KEY_(.+)$/.exec(word)?.[1]).find((name) => name && name in STEAM_KEYS);
  if (!key) return undefined;

  return { keys: [...modifiers, STEAM_KEYS[key]] };
}

/**
 * How a hotkey reads, e.g. "Ctrl+F11".
 */
export function describeHotkey(hotkey: Hotkey): string {
  const names: Record<number, string> = { [VK_CONTROL]: "Ctrl", [VK_MENU]: "Alt", [VK_SHIFT]: "Shift" };
  for (const [name, code] of Object.entries(STEAM_KEYS)) names[code] ??= name;
  return hotkey.keys.map((code) => names[code] ?? `0x${code.toString(16)}`).join("+");
}

// Presses keys with SendInput: input as if typed, delivered to the window in front.
// One line in ("17,122e" = codes, "e" for an extended key), one line out (events sent).
const SEND_INPUT_SCRIPT = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class SuperiorSteamKeys {
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit, Size = 40)] struct INPUT { [FieldOffset(0)] public uint type; [FieldOffset(8)] public KEYBDINPUT ki; }
  [DllImport("user32.dll")] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint mapType);
  static INPUT Key(ushort code, bool extended, bool up) {
    var input = new INPUT { type = 1 };
    input.ki.wVk = code;
    input.ki.wScan = (ushort)MapVirtualKey(code, 0);
    input.ki.dwFlags = (extended ? 1u : 0u) | (up ? 2u : 0u);
    return input;
  }
  public static uint Press(string line) {
    var keys = line.Split(',');
    var inputs = new INPUT[keys.Length * 2];
    for (int i = 0; i < keys.Length; i++) {
      bool extended = keys[i].EndsWith("e");
      ushort code = ushort.Parse(keys[i].TrimEnd('e'));
      inputs[i] = Key(code, extended, false);
      inputs[inputs.Length - 1 - i] = Key(code, extended, true);
    }
    return SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
  }
}
"@
[Console]::Out.WriteLine("ready")
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try { [Console]::Out.WriteLine([SuperiorSteamKeys]::Press($line)) } catch { [Console]::Out.WriteLine("0") }
}
`;

const powershellExe = path.join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);

// Starting PowerShell and compiling the helper takes about a second, so it is done
// once and the process kept for the next press.
let helper: { process: ChildProcessWithoutNullStreams; ready: Promise<void> } | null = null;
let waiting: ((line: string) => void)[] = [];
let queue: Promise<unknown> = Promise.resolve();

function startHelper(): NonNullable<typeof helper> {
  const child = spawn(
    powershellExe,
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      Buffer.from(SEND_INPUT_SCRIPT, "utf16le").toString("base64"),
    ],
    { windowsHide: true },
  );

  let output = "";
  child.stdout.on("data", (data: Buffer) => {
    output += data.toString();
    let newline: number;
    while ((newline = output.indexOf("\n")) >= 0) {
      const line = output.slice(0, newline).trim();
      output = output.slice(newline + 1);
      waiting.shift()?.(line);
    }
  });

  const started: NonNullable<typeof helper> = {
    process: child,
    ready: new Promise<void>((resolve, reject) => {
      waiting.push((line) => (line === "ready" ? resolve() : reject(new Error(`Unexpected answer: ${line}`))));
      child.once("error", reject);
    }),
  };

  // A helper that failed to start is started again next time.
  child.once("error", () => {
    if (helper === started) helper = null;
  });
  child.once("exit", () => {
    if (helper === started) helper = null;
    // Nobody will answer the requests still waiting.
    const pending = waiting;
    waiting = [];
    pending.forEach((answer) => answer("0"));
  });
  // Whoever presses a key hears about a failure; nobody else has to.
  started.ready.catch(() => undefined);
  return started;
}

/**
 * Get ready to press hotkeys. Starting takes a moment (seconds while a game keeps the
 * computer busy), so this is best done before the first press.
 */
export function prepareKeyboard(): void {
  helper ??= startHelper();
}

/**
 * Press a hotkey, as if it was typed: it goes to the window in front (the game).
 * Rejects when Windows took none of it.
 */
export function pressHotkey(hotkey: Hotkey): Promise<void> {
  const line = hotkey.keys.map((code) => `${code}${EXTENDED_KEYS.has(code) ? "e" : ""}`).join(",");

  const run = queue.then(async () => {
    helper ??= startHelper();
    const { process: child, ready } = helper;
    await ready;

    const answer = await new Promise<string>((resolve) => {
      waiting.push(resolve);
      child.stdin.write(`${line}\n`);
    });
    if (Number(answer) === 0) throw new Error(`Windows took none of ${describeHotkey(hotkey)}`);
  });

  queue = run.catch(() => undefined);
  return run;
}
