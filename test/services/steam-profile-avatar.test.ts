import jpeg from "jpeg-js";
import UPNG from "upng-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { avatarJpegToPng, getProfileAvatar, parseProfileAvatarUrl } from "../../src/services/steam-profile";

const HASH_A = "af6a683a6b239c01e7d3c9ce9b67814286e42a81";
const HASH_B = "53f89400a96611bd13884432f2cbbdc43dab719a";
const avatarUrl = (hash: string): string => `https://avatars.fastly.steamstatic.com/${hash}_full.jpg`;

/** A profile as Steam serves it with `?xml=1`: its own avatar first, then its groups'. */
const profileXml = (hash: string): string => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><profile>
	<steamID64>76561190000000001</steamID64>
	<avatarIcon><![CDATA[https://avatars.fastly.steamstatic.com/${hash}.jpg]]></avatarIcon>
	<avatarFull><![CDATA[${avatarUrl(hash)}]]></avatarFull>
	<groups><group><avatarFull><![CDATA[${avatarUrl("0".repeat(40))}]]></avatarFull></group></groups>
</profile>`;

/** A small one-colour JPEG. */
function jpegOf(red: number): Uint8Array {
  const data = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < data.length; i += 4) data.set([red, 0, 0, 255], i);
  return new Uint8Array(jpeg.encode({ data, width: 8, height: 8 }, 90).data);
}

describe("parseProfileAvatarUrl", () => {
  it("finds the profile's own avatar", () => {
    expect(parseProfileAvatarUrl(profileXml(HASH_A))).toBe(avatarUrl(HASH_A));
  });

  it("rejects an address that is not on Steam's avatar host", () => {
    expect(parseProfileAvatarUrl("<avatarFull><![CDATA[https://example.com/a_full.jpg]]></avatarFull>")).toBeNull();
    expect(parseProfileAvatarUrl("<profile></profile>")).toBeNull();
  });
});

describe("avatarJpegToPng", () => {
  it("gives a PNG of the same picture", () => {
    const dataUri = avatarJpegToPng(jpegOf(200));

    expect(dataUri.startsWith("data:image/png;base64,")).toBe(true);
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

describe("getProfileAvatar", () => {
  /** Stand in for Steam: a profile whose avatar can be changed. */
  function fakeSteam(initial: string): { change(hash: string): void; downloads(): number } {
    let hash = initial;
    let downloads = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("steamcommunity.com/profiles/")) return new Response(profileXml(hash));

        downloads++;
        return new Response(jpegOf(url.includes(HASH_A) ? 200 : 40));
      }),
    );

    return {
      change: (next) => {
        hash = next;
      },
      downloads: () => downloads,
    };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not download an avatar again that has not changed", async () => {
    const steam = fakeSteam(HASH_A);

    const first = await getProfileAvatar("2001");

    expect(first).not.toBeNull();
    expect(await getProfileAvatar("2001", { recheck: true })).toBe(first);
    expect(steam.downloads()).toBe(1);
  });

  it("picks up an avatar changed on Steam", async () => {
    const steam = fakeSteam(HASH_A);

    const first = await getProfileAvatar("2002");
    steam.change(HASH_B);

    expect(await getProfileAvatar("2002")).toBe(first); // not asked again yet
    expect(await getProfileAvatar("2002", { recheck: true })).not.toBe(first);
    expect(steam.downloads()).toBe(2);
  });

  it("keeps the avatar it has when Steam cannot be reached", async () => {
    fakeSteam(HASH_A);
    const first = await getProfileAvatar("2003");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );

    expect(await getProfileAvatar("2003", { recheck: true })).toBe(first);
  });

  it("gives nothing when Steam was never reached", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );

    expect(await getProfileAvatar("2004")).toBeNull();
  });
});
