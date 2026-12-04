import UPNG from "upng-js";
import { describe, expect, it } from "vitest";
import { decodeAvatarFrame, thinOutFrames } from "../../src/services/steam-profile";

describe("thinOutFrames", () => {
  it("keeps every third frame of a 30 fps animation", () => {
    const { indexes, frameDelayMs } = thinOutFrames(180, 33);

    expect(indexes).toHaveLength(60);
    expect(indexes.slice(0, 3)).toEqual([0, 3, 6]);
    expect(frameDelayMs).toBe(99);
  });

  it("keeps all frames of a slow animation", () => {
    expect(thinOutFrames(4, 250)).toEqual({ indexes: [0, 1, 2, 3], frameDelayMs: 250 });
  });

  it("limits how many frames a long animation keeps", () => {
    const { indexes, frameDelayMs } = thinOutFrames(900, 100);

    expect(indexes).toHaveLength(90);
    expect(frameDelayMs).toBe(1000);
  });

  it("treats a single frame as a still image", () => {
    expect(thinOutFrames(1, 0)).toEqual({ indexes: [0], frameDelayMs: 0 });
  });
});

describe("decodeAvatarFrame", () => {
  const SIZE = 16;

  // Distinct, non-trivial pixels per seed (UPNG cannot round-trip tiny animations).
  function pixels(seed: number): ArrayBuffer {
    const rgba = new Uint8Array(SIZE * SIZE * 4);
    for (let i = 0; i < rgba.length; i++) {
      rgba[i] = i % 4 === 3 ? 255 : (i * seed + (i >> 3)) & 255;
    }
    return rgba.buffer;
  }

  it("decodes a still PNG into one image", async () => {
    const png = UPNG.encode([pixels(3)], SIZE, SIZE, 0);

    const frame = await decodeAvatarFrame(png);

    expect(frame?.frames).toHaveLength(1);
    expect(frame?.frames[0]).toMatch(/^data:image/);
  });

  it("decodes an animated PNG into its frames", async () => {
    const png = UPNG.encode([pixels(3), pixels(5), pixels(7)], SIZE, SIZE, 0, [200, 200, 200]);

    const frame = await decodeAvatarFrame(png);

    expect(frame?.frames).toHaveLength(3);
    expect(frame?.frameDelayMs).toBe(200);
    expect(new Set(frame?.frames).size).toBe(3);
  });
});
