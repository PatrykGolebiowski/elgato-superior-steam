import fs from "fs/promises";
import path from "path";
import { crc32 } from "zlib";

/**
 * A non-Steam game the user added to Steam ("Add a Non-Steam Game").
 */
export type SteamShortcut = {
  /**
   * The ID Steam launches and logs it by (`steam://rungameid/<id>`, `gameprocess_log.txt`),
   * as a decimal string: too big for a number. Used wherever a Steam app uses its app ID.
   */
  gameId: string;
  /** The 32-bit ID Steam gives the shortcut (`appid` in `shortcuts.vdf`, unsigned). */
  appId: number;
  name: string;
  /** Program Steam starts, without the quotes Steam keeps around it. */
  exe: string;
  /** Picture the user chose for it in Steam, if any: an image, an .ico or a program. */
  icon: string;
};

// Value types of Steam's binary VDF.
const TYPE_MAP = 0x00;
const TYPE_STRING = 0x01;
const TYPE_INT32 = 0x02;
const TYPE_FLOAT32 = 0x03;
const TYPE_POINTER = 0x04;
const TYPE_WIDESTRING = 0x05;
const TYPE_COLOR = 0x06;
const TYPE_UINT64 = 0x07;
const TYPE_END = 0x08;
const TYPE_INT64 = 0x0a;

type BinaryVdf = { [key: string]: string | number | bigint | BinaryVdf };

/**
 * Parse Steam's binary VDF (`shortcuts.vdf`, `appinfo` entries, ...).
 */
export function parseBinaryVdf(data: Buffer): BinaryVdf {
  let offset = 0;

  const readString = (): string => {
    const end = data.indexOf(0, offset);
    if (end < 0) throw new Error("Unterminated string in binary VDF");
    const text = data.toString("utf8", offset, end);
    offset = end + 1;
    return text;
  };

  const readMap = (): BinaryVdf => {
    const map: BinaryVdf = {};
    while (offset < data.length) {
      const type = data[offset++];
      if (type === TYPE_END) return map;

      const key = readString();
      switch (type) {
        case TYPE_MAP:
          map[key] = readMap();
          break;
        case TYPE_STRING:
          map[key] = readString();
          break;
        case TYPE_INT32:
        case TYPE_POINTER:
        case TYPE_COLOR:
          map[key] = data.readInt32LE(offset);
          offset += 4;
          break;
        case TYPE_FLOAT32:
          map[key] = data.readFloatLE(offset);
          offset += 4;
          break;
        case TYPE_UINT64:
          map[key] = data.readBigUInt64LE(offset);
          offset += 8;
          break;
        case TYPE_INT64:
          map[key] = data.readBigInt64LE(offset);
          offset += 8;
          break;
        case TYPE_WIDESTRING: {
          let end = offset;
          while (end + 1 < data.length && (data[end] !== 0 || data[end + 1] !== 0)) end += 2;
          map[key] = data.toString("utf16le", offset, end);
          offset = end + 2;
          break;
        }
        default:
          throw new Error(`Unknown binary VDF type ${type}`);
      }
    }
    return map;
  };

  return readMap();
}

/**
 * The ID Steam launches a shortcut by, from its 32-bit app ID.
 */
export function shortcutGameId(appId: number): string {
  return ((BigInt(appId >>> 0) << 32n) | 0x02000000n).toString();
}

/**
 * Whether an ID is a shortcut's game ID rather than a Steam app ID.
 */
export function isShortcutId(id: string): boolean {
  return /^\d+$/.test(id) && BigInt(id) > 0xffffffffn;
}

/**
 * The ID Steam logs when a shortcut stops (`Remove -1692332769 from running list`):
 * its app ID as a signed number. A Steam app's ID is left as it is.
 */
export function runningListId(id: string): string {
  return isShortcutId(id) ? String(BigInt.asIntN(32, BigInt(id) >> 32n)) : id;
}

/**
 * The other way round: the game ID for an ID from Steam's running list.
 */
export function fromRunningListId(id: string): string {
  return id.startsWith("-") ? shortcutGameId(Number(id)) : id;
}

function unquote(text: string): string {
  return text.trim().replace(/^"(.*)"$/, "$1");
}

/**
 * The shortcuts in a `shortcuts.vdf`.
 */
export function parseShortcuts(data: Buffer): SteamShortcut[] {
  const root = parseBinaryVdf(data);
  // Key names have changed case over the years ("appname" / "AppName").
  const field = (entry: BinaryVdf, name: string) =>
    Object.entries(entry).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];

  const list = field(root, "shortcuts");
  if (typeof list !== "object" || list === null) return [];

  const shortcuts: SteamShortcut[] = [];
  for (const entry of Object.values(list)) {
    if (typeof entry !== "object" || entry === null) continue;

    const name = String(field(entry, "AppName") ?? "");
    const exe = String(field(entry, "Exe") ?? "");
    if (!name || !exe) continue;

    // Older Steam stored no ID and worked it out from the program and the name.
    const stored = field(entry, "appid");
    const appId = typeof stored === "number" ? stored >>> 0 : (crc32(exe + name) | 0x80000000) >>> 0;

    shortcuts.push({
      gameId: shortcutGameId(appId),
      appId,
      name,
      exe: unquote(exe),
      icon: unquote(String(field(entry, "icon") ?? "")),
    });
  }
  return shortcuts;
}

/**
 * The shortcuts of every account on this PC that has some; one of each, as accounts
 * may share them.
 */
export async function readShortcuts(steamPath: string): Promise<SteamShortcut[]> {
  const userdata = path.join(steamPath, "userdata");
  let accounts: string[];
  try {
    accounts = await fs.readdir(userdata);
  } catch {
    return [];
  }

  const shortcuts = new Map<string, SteamShortcut>();
  for (const account of accounts) {
    try {
      const data = await fs.readFile(path.join(userdata, account, "config", "shortcuts.vdf"));
      for (const shortcut of parseShortcuts(data)) {
        if (!shortcuts.has(shortcut.gameId)) shortcuts.set(shortcut.gameId, shortcut);
      }
    } catch {
      // No shortcuts for this account, or a file Steam is writing right now.
    }
  }
  return [...shortcuts.values()];
}
