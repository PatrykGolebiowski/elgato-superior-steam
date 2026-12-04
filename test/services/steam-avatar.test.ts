import fs from "fs/promises";
import os from "os";
import path from "path";
import jpeg from "jpeg-js";
import UPNG from "upng-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AvatarTracker,
  avatarJpegToPng,
  parseClientAvatarHash,
  parseProfileAvatarHash,
} from "../../src/services/steam-avatar";

const RABBIT = "af6a683a6b239c01e7d3c9ce9b67814286e42a81";
const KNIGHT = "53f89400a96611bd13884432f2cbbdc43dab719a";
const BEACH = "b3877044cdfff2ddb4288f670e0656064d9f1b2d";
const REDS: Record<string, number> = { [RABBIT]: 40, [KNIGHT]: 120, [BEACH]: 200 };

const STEAM_ID = "76561197960265729";
const ACCOUNT_ID = "1";

/** A profile as Steam serves it with `?xml=1`: its own avatar first, then its groups'. */
const profileXml = (hash: string): string => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><profile>
	<avatarIcon><![CDATA[https://avatars.fastly.steamstatic.com/${hash}.jpg]]></avatarIcon>
	<avatarFull><![CDATA[https://avatars.fastly.steamstatic.com/${hash}_full.jpg]]></avatarFull>
	<groups><group><avatarFull><![CDATA[https://avatars.fastly.steamstatic.com/${"1".repeat(40)}_full.jpg]]></avatarFull></group></groups>
</profile>`;

/** The part of `localconfig.vdf` that matters: the account's own entry, then a friend's. */
const localConfig = (hash: string): string => `"UserLocalConfigStore"
{
	"friends"
	{
		"${ACCOUNT_ID}"
		{
			"NameHistory"
			{
				"0"		"Someone"
			}
			"avatar"		"${hash}"
		}
		"2"
		{
			"avatar"		"${"2".repeat(40)}"
		}
	}
}
`;

/** A small one-colour JPEG. */
function jpegOf(red: number): Uint8Array {
  const data = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < data.length; i += 4) data.set([red, 0, 0, 255], i);
  return new Uint8Array(jpeg.encode({ data, width: 8, height: 8 }, 90).data);
}

const imageOf = (hash: string): string => avatarJpegToPng(jpegOf(REDS[hash]));

describe("parsing", () => {
  it("finds the profile's own avatar", () => {
    expect(parseProfileAvatarHash(profileXml(RABBIT))).toBe(RABBIT);
    expect(parseProfileAvatarHash("<avatarFull><![CDATA[https://example.com/a_full.jpg]]></avatarFull>")).toBeNull();
    expect(parseProfileAvatarHash("<profile></profile>")).toBeNull();
  });

  it("finds the account's own avatar in the client's config", () => {
    expect(parseClientAvatarHash(localConfig(RABBIT), ACCOUNT_ID)).toBe(RABBIT);
    expect(parseClientAvatarHash(localConfig("0".repeat(40)), ACCOUNT_ID)).toBeNull();
    expect(parseClientAvatarHash(localConfig(RABBIT), "3")).toBeNull();
  });
});

describe("avatarJpegToPng", () => {
  it("gives a PNG of the same picture", () => {
    const dataUri = avatarJpegToPng(jpegOf(200));
    const png = Buffer.from(dataUri.slice(dataUri.indexOf(",") + 1), "base64");
    const image = UPNG.decode(png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) as ArrayBuffer);
    const [r, g, b, a] = new Uint8Array(UPNG.toRGBA8(image)[0]);

    expect([image.width, image.height]).toEqual([8, 8]);
    expect(Math.abs(r - 200)).toBeLessThan(6); // JPEG is lossy
    expect(g).toBeLessThan(6);
    expect(b).toBeLessThan(6);
    expect(a).toBe(255);
  });
});

describe("AvatarTracker", () => {
  let steamPath: string;
  let writes = 0;
  let profile: string;
  let online: boolean;
  let downloads: number;

  /** Change the avatar the way Steam's client notes it. */
  async function clientNotes(hash: string): Promise<void> {
    const file = path.join(steamPath, "userdata", ACCOUNT_ID, "config", "localconfig.vdf");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, localConfig(hash));
    const modified = new Date(Date.UTC(2026, 11, 4, 12, 0, writes++));
    await fs.utimes(file, modified, modified);
  }

  beforeEach(async () => {
    steamPath = await fs.mkdtemp(path.join(os.tmpdir(), "superior-steam-avatar-"));
    profile = RABBIT;
    online = true;
    downloads = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (!online) throw new Error("offline");
        if (url.includes("steamcommunity.com/profiles/")) return new Response(profileXml(profile));

        downloads++;
        const hash = /([0-9a-f]{40})_full/.exec(url)![1];
        return new Response(jpegOf(REDS[hash]) as Uint8Array<ArrayBuffer>);
      }),
    );
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await fs.rm(steamPath, { recursive: true, force: true });
  });

  it("follows the avatar Steam's client notes", async () => {
    const tracker = new AvatarTracker();
    await clientNotes(KNIGHT);
    expect(await tracker.checkClient(steamPath, STEAM_ID)).toBe(true);
    expect(await tracker.checkClient(steamPath, STEAM_ID)).toBe(false);

    await clientNotes(BEACH);
    expect(await tracker.checkClient(steamPath, STEAM_ID)).toBe(true);
    expect(tracker.image(STEAM_ID)).toBe(imageOf(BEACH));
  });

  it("does not go back to an old avatar when the profile lags behind", async () => {
    const tracker = new AvatarTracker();
    await tracker.checkProfile(STEAM_ID); // the rabbit, from before
    await clientNotes(KNIGHT);
    await tracker.checkClient(steamPath, STEAM_ID);
    await clientNotes(BEACH);
    await tracker.checkClient(steamPath, STEAM_ID);

    expect(await tracker.checkProfile(STEAM_ID)).toBe(false); // still says rabbit
    expect(tracker.image(STEAM_ID)).toBe(imageOf(BEACH));
  });

  it("does not take the profile's first answer over a change it has seen", async () => {
    const tracker = new AvatarTracker();
    await clientNotes(KNIGHT);
    await tracker.checkClient(steamPath, STEAM_ID);
    await clientNotes(BEACH);
    await tracker.checkClient(steamPath, STEAM_ID);

    expect(await tracker.checkProfile(STEAM_ID)).toBe(false);
    expect(tracker.image(STEAM_ID)).toBe(imageOf(BEACH));
  });

  it("follows a change made elsewhere, which only the profile knows about", async () => {
    const tracker = new AvatarTracker();
    await clientNotes(RABBIT);
    await tracker.checkClient(steamPath, STEAM_ID);
    expect(await tracker.checkProfile(STEAM_ID)).toBe(false);
    expect(downloads).toBe(1);

    profile = KNIGHT;
    expect(await tracker.checkProfile(STEAM_ID)).toBe(true);
    expect(tracker.image(STEAM_ID)).toBe(imageOf(KNIGHT));
  });

  it("keeps its avatar offline and catches up afterwards", async () => {
    const tracker = new AvatarTracker();
    await tracker.checkProfile(STEAM_ID);

    online = false;
    await clientNotes(BEACH);
    expect(await tracker.checkClient(steamPath, STEAM_ID)).toBe(false);
    expect(tracker.image(STEAM_ID)).toBe(imageOf(RABBIT));

    online = true;
    expect(await tracker.checkProfile(STEAM_ID)).toBe(true);
    expect(tracker.image(STEAM_ID)).toBe(imageOf(BEACH));
  });

  it("knows nothing about an account Steam was never reached for", async () => {
    online = false;
    const tracker = new AvatarTracker();

    expect(await tracker.checkClient(steamPath, STEAM_ID)).toBe(false);
    expect(await tracker.checkProfile(STEAM_ID)).toBe(false);
    expect(tracker.image(STEAM_ID)).toBeUndefined();
  });
});
