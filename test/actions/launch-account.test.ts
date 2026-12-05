import fs from "fs/promises";
import os from "os";
import path from "path";
import jpeg from "jpeg-js";
import { GifWriter } from "omggif";
import UPNG from "upng-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const keys = vi.hoisted(() => [] as unknown[]);
const steam = vi.hoisted(() => ({ path: "" }));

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
    getSteamPath: () => steam.path,
    getLoggedInUsers: () => [
      { steamId64: "76561197960265729", accountName: "someone", personaName: "Someone", avatarBase64: "" },
    ],
  };
  return { getSteam: async () => instance, tryGetSteam: async () => instance, getSteamRunning: () => true };
});

import { LaunchAccount } from "../../src/actions/launch-account";
import { encodePng } from "../../src/services/png";

// Every avatar is one colour, so a key image says which avatar it shows.
const RED = { knight: 120, beach: 200 };
const HASH = { knight: "b".repeat(40), beach: "c".repeat(40) };
type Avatar = keyof typeof RED;

// Every frame is see-through but for a corner, whose colour says which frame it is.
const GREEN = { gold: 100, snow: 200 };
const FRAME_HASH = { gold: "d".repeat(40), snow: "e".repeat(40) };
type Frame = keyof typeof GREEN;

function frameOf(frame: Frame): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(144 * 144 * 4);
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 5; x++) data.set([0, GREEN[frame], 0, 255], (y * 144 + x) * 4);
  }
  return new Uint8Array(encodePng(data, 144, 144));
}

function jpegOf(avatar: Avatar): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < data.length; i += 4) data.set([RED[avatar], 0, 0, 255], i);
  return new Uint8Array(jpeg.encode({ data, width: 8, height: 8 }, 95).data);
}

/** An animated avatar: the avatar's colour, with a hint of blue to tell it from the still one. */
function gifOf(avatar: Avatar): Uint8Array<ArrayBuffer> {
  const buffer: number[] = [];
  const colour = (RED[avatar] << 16) | 100;
  const writer = new GifWriter(buffer as unknown as Buffer, 2, 2, { palette: [colour, colour], loop: 0 });
  writer.addFrame(0, 0, 2, 2, [0, 0, 0, 0], { delay: 10 });
  writer.addFrame(0, 0, 2, 2, [0, 0, 0, 0], { delay: 10 });
  writer.end();
  return new Uint8Array(buffer);
}

function describeImage(dataUri: string): string {
  const png = Buffer.from(dataUri.slice(dataUri.indexOf(",") + 1), "base64");
  const image = UPNG.decode(png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) as ArrayBuffer);
  const pixels = new Uint8Array(UPNG.toRGBA8(image)[0]);
  const [r, , b] = pixels.subarray(((image.height / 2) * image.width + image.width / 2) * 4);
  const worn = (Object.keys(GREEN) as Frame[]).find((name) => GREEN[name] === pixels[1]);
  const avatar = (Object.keys(RED) as Avatar[]).find((name) => Math.abs(RED[name] - r) < 8);
  return `${avatar}${b > 50 ? " moving" : ""}${worn ? ` in ${worn}` : ""}`;
}

let shown: string[];
let profile: Avatar;
let equipped: Avatar;
let frame: Frame | null;

async function clientNotes(avatar: Avatar, modified: string): Promise<void> {
  const file = path.join(steam.path, "userdata", "1", "config", "localconfig.vdf");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `"UserLocalConfigStore"\n{\n"friends"\n{\n"1"\n{\n"avatar"\t\t"${HASH[avatar]}"\n}\n}\n}\n`);
  await fs.utimes(file, new Date(modified), new Date(modified));
}

beforeEach(async () => {
  steam.path = await fs.mkdtemp(path.join(os.tmpdir(), "superior-steam-account-"));
  shown = [];
  frame = null;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const asked = (Object.keys(HASH) as Avatar[]).find((name) => url.includes(HASH[name]));
      if (asked) return new Response(url.endsWith(".gif") ? gifOf(asked) : jpegOf(asked));

      const askedFrame = (Object.keys(FRAME_HASH) as Frame[]).find((name) => url.includes(FRAME_HASH[name]));
      if (askedFrame) {
        await new Promise((resolve) => setTimeout(resolve, 300)); // frames are large
        return new Response(frameOf(askedFrame));
      }

      if (url.includes("steamcommunity.com")) {
        return new Response(`<avatarFull>https://avatars.x.steamstatic.com/${HASH[profile]}_full.jpg</avatarFull>`);
      }
      const image = `items/1/${HASH[equipped]}.gif`;
      const avatar_frame = frame ? { image_small: `items/1/${FRAME_HASH[frame]}.png` } : {};
      return new Response(JSON.stringify({ response: { animated_avatar: { image_small: image }, avatar_frame } }));
    }),
  );
});

afterEach(async () => {
  keys.length = 0;
  vi.unstubAllGlobals();
  await fs.rm(steam.path, { recursive: true, force: true });
});

const settings = { accountName: "someone", personaName: "Someone", avatarFrame: "animated" };

function addKey(): unknown {
  const key = {
    id: "key",
    isKey: () => true,
    getSettings: async () => settings,
    setImage: async (image?: string) => {
      const description = image ? describeImage(image) : "default";
      if (shown.at(-1) !== description) shown.push(description);
    },
  };
  keys.push(key);
  return key;
}

it("goes straight from one animated avatar to the next", async () => {
  const key = addKey();
  profile = "knight";
  equipped = "knight";
  await clientNotes("knight", "2026-12-04T10:00:00Z");

  const action = new LaunchAccount();
  await action.onWillAppear({ action: key, payload: { settings } } as never);
  await vi.waitFor(() => expect(shown.at(-1)).toBe("knight moving"), 5000);

  // The profile and the equipped items go on naming the knight for a moment.
  shown = [];
  await clientNotes("beach", "2026-12-04T10:02:00Z");
  await vi.waitFor(() => expect(shown.at(-1)).toBe("beach"), 3000);
  equipped = "beach";
  await vi.waitFor(() => expect(shown.at(-1)).toBe("beach moving"), 5000);

  // At most one last image of the old animation, then nothing but the new avatar.
  if (shown[0] === "knight moving") shown.shift();
  expect(shown).toEqual(["beach", "beach moving"]);

  keys.length = 0;
  action.onWillDisappear({ action: key } as never);
}, 15000);

it("shows a new avatar and a new frame together", async () => {
  const key = addKey();
  profile = "knight";
  equipped = "knight";
  frame = "gold";
  await clientNotes("knight", "2026-12-04T10:00:00Z");

  const action = new LaunchAccount();
  await action.onWillAppear({ action: key, payload: { settings } } as never);
  await vi.waitFor(() => expect(shown.at(-1)).toBe("knight moving in gold"), 5000);

  shown = [];
  equipped = "beach";
  frame = "snow";
  await clientNotes("beach", "2026-12-04T10:01:00Z");
  await vi.waitFor(() => expect(shown.at(-1)).toBe("beach moving in snow"), 3000);

  if (shown[0] === "knight moving in gold") shown.shift();
  expect(shown).toEqual(["beach in snow", "beach moving in snow"]);

  keys.length = 0;
  action.onWillDisappear({ action: key } as never);
}, 15000);

it("shows a new avatar and its animation together when Steam names the animation first", async () => {
  const key = addKey();
  profile = "knight";
  equipped = "knight";
  await clientNotes("knight", "2026-12-04T10:00:00Z");

  const action = new LaunchAccount();
  await action.onWillAppear({ action: key, payload: { settings } } as never);
  await vi.waitFor(() => expect(shown.at(-1)).toBe("knight moving"), 5000);

  // Something else makes Steam's client write its config, so the items are looked at early.
  shown = [];
  equipped = "beach";
  await clientNotes("knight", "2026-12-04T10:01:00Z");
  await new Promise((resolve) => setTimeout(resolve, 900));
  await clientNotes("beach", "2026-12-04T10:02:00Z");
  await vi.waitFor(() => expect(shown.at(-1)).toBe("beach moving"), 3000);

  if (shown[0] === "knight moving") shown.shift();
  expect(shown).toEqual(["beach", "beach moving"]);

  keys.length = 0;
  action.onWillDisappear({ action: key } as never);
}, 15000);

it("soon shows a profile item changed on its own", async () => {
  const key = addKey();
  profile = "knight";
  equipped = "knight";
  await clientNotes("knight", "2026-12-04T10:00:00Z");

  const action = new LaunchAccount();
  await action.onWillAppear({ action: key, payload: { settings } } as never);
  await vi.waitFor(() => expect(shown.at(-1)).toBe("knight moving"), 5000);

  equipped = "beach";
  await clientNotes("knight", "2026-12-04T10:01:00Z"); // written, though the avatar is the same
  await vi.waitFor(() => expect(shown.at(-1)).toBe("beach moving"), 4000);

  keys.length = 0;
  action.onWillDisappear({ action: key } as never);
}, 15000);

it("leaves no animation behind when its page is left and opened again", async () => {
  const key = addKey();
  profile = "knight";
  equipped = "knight";
  await clientNotes("knight", "2026-12-04T10:00:00Z");

  const action = new LaunchAccount();
  await action.onWillAppear({ action: key, payload: { settings } } as never);
  await vi.waitFor(() => expect(shown.at(-1)).toBe("knight moving"), 5000);

  // Come back twice in a row, the second time while the first is still being drawn.
  const appear = (): Promise<void> => action.onWillAppear({ action: key, payload: { settings } } as never);
  const leave = (): void => action.onWillDisappear({ action: key } as never);
  leave();
  const first = appear();
  leave();
  await Promise.all([first, appear()]);

  leave();
  await new Promise((resolve) => setTimeout(resolve, 50)); // an image already on its way
  shown = [];
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(shown).toEqual([]);
}, 15000);
