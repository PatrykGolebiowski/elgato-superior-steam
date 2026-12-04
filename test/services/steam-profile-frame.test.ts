import { afterEach, describe, expect, it, vi } from "vitest";
import { getAvatarFrame } from "../../src/services/steam-profile";

/**
 * Stand in for Steam: the equipped-items API answers with `imagePath` (changeable),
 * the asset host with a fresh buffer per download.
 */
function fakeSteam(initialPath: string | null): { equip(path: string | null): void; downloads(): number } {
  let imagePath = initialPath;
  let downloads = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.includes("GetProfileItemsEquipped")) {
        const avatarFrame = imagePath ? { image_small: imagePath } : {};
        return new Response(JSON.stringify({ response: { avatar_frame: avatarFrame } }));
      }

      downloads++;
      return new Response(new Uint8Array([downloads]));
    }),
  );

  return {
    equip: (path) => {
      imagePath = path;
    },
    downloads: () => downloads,
  };
}

describe("getAvatarFrame", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps the frame it has until asked to check again", async () => {
    const steam = fakeSteam("items/1/aaaa.png");

    const first = await getAvatarFrame("1001");
    steam.equip("items/1/bbbb.png");

    expect(await getAvatarFrame("1001")).toBe(first);
    expect(steam.downloads()).toBe(1);
  });

  it("does not download a frame again that is still equipped", async () => {
    const steam = fakeSteam("items/1/aaaa.png");

    const first = await getAvatarFrame("1002");

    expect(await getAvatarFrame("1002", { recheck: true })).toBe(first);
    expect(steam.downloads()).toBe(1);
  });

  it("picks up a frame changed on Steam", async () => {
    const steam = fakeSteam("items/1/aaaa.png");

    const first = await getAvatarFrame("1003");
    steam.equip("items/1/bbbb.png");
    const second = await getAvatarFrame("1003", { recheck: true });

    expect(second).not.toBe(first);
    expect(steam.downloads()).toBe(2);
  });

  it("picks up a frame taken off on Steam", async () => {
    const steam = fakeSteam("items/1/aaaa.png");

    expect(await getAvatarFrame("1004")).not.toBeNull();
    steam.equip(null);

    expect(await getAvatarFrame("1004", { recheck: true })).toBeNull();
  });

  it("keeps the frame it has when Steam cannot be reached", async () => {
    fakeSteam("items/1/aaaa.png");
    const first = await getAvatarFrame("1005");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );

    expect(await getAvatarFrame("1005", { recheck: true })).toBe(first);

    // ... and leaves Steam alone for a while.
    expect(await getAvatarFrame("1005", { recheck: true })).toBe(first);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
