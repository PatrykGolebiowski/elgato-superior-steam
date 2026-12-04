import UPNG from "upng-js";
import { describe, expect, it } from "vitest";
import { blendOver, renderFramedAvatar, resizeRgba, thinOutFrames } from "../../src/services/steam-profile";

describe("thinOutFrames", () => {
  it("keeps every frame of a 30 fps animation", () => {
    const { indexes, frameDelayMs } = thinOutFrames(180, 33);

    expect(indexes).toHaveLength(180);
    expect(frameDelayMs).toBe(33);
  });

  it("thins out an animation that is faster than 30 fps", () => {
    const { indexes, frameDelayMs } = thinOutFrames(120, 16);

    expect(indexes.slice(0, 3)).toEqual([0, 2, 4]);
    expect(frameDelayMs).toBe(32);
  });

  it("keeps all frames of a slow animation", () => {
    expect(thinOutFrames(4, 250)).toEqual({ indexes: [0, 1, 2, 3], frameDelayMs: 250 });
  });

  it("limits how many frames a long animation keeps", () => {
    const { indexes, frameDelayMs } = thinOutFrames(900, 33);

    expect(indexes).toHaveLength(180);
    expect(frameDelayMs).toBe(165);
  });

  it("treats a single frame as a still image", () => {
    expect(thinOutFrames(1, 0)).toEqual({ indexes: [0], frameDelayMs: 0 });
  });
});

describe("resizeRgba", () => {
  it("keeps a solid colour solid", () => {
    const source = new Uint8Array(4 * 4 * 4).fill(200);

    const resized = resizeRgba(source, 4, 4, 7, 3);

    expect(resized).toHaveLength(7 * 3 * 4);
    expect([...new Set(resized)]).toEqual([200]);
  });

  it("averages neighbouring pixels when shrinking", () => {
    // 2x1: black, white
    const source = new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255]);

    expect([...resizeRgba(source, 2, 1, 1, 1)]).toEqual([128, 128, 128, 255]);
  });
});

describe("blendOver", () => {
  it("shows the base through a transparent overlay", () => {
    const base = new Uint8Array([10, 20, 30, 255]);
    const overlay = new Uint8Array([200, 200, 200, 0]);

    expect([...blendOver(base, overlay)]).toEqual([10, 20, 30, 255]);
  });

  it("covers the base with an opaque overlay", () => {
    const base = new Uint8Array([10, 20, 30, 255]);
    const overlay = new Uint8Array([200, 100, 50, 255]);

    expect([...blendOver(base, overlay)]).toEqual([200, 100, 50, 255]);
  });

  it("stays transparent where both are transparent", () => {
    expect([...blendOver(new Uint8Array(4), new Uint8Array(4))]).toEqual([0, 0, 0, 0]);
  });
});

describe("renderFramedAvatar", () => {
  const SIZE = 16;

  // Distinct, non-trivial pixels per seed (UPNG cannot round-trip tiny animations).
  function pixels(seed: number): ArrayBuffer {
    const rgba = new Uint8Array(SIZE * SIZE * 4);
    for (let i = 0; i < rgba.length; i++) {
      rgba[i] = i % 4 === 3 ? 128 : (i * seed + (i >> 3)) & 255;
    }
    return rgba.buffer;
  }

  const avatar = new Uint8Array(UPNG.encode([pixels(11)], SIZE, SIZE, 0));
  const animatedFrame = UPNG.encode([pixels(3), pixels(5), pixels(7)], SIZE, SIZE, 0, [200, 200, 200]);

  function decode(dataUri: string): { width: number; height: number } {
    const png = Buffer.from(dataUri.slice(dataUri.indexOf(",") + 1), "base64");
    const image = UPNG.decode(png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) as ArrayBuffer);
    return { width: image.width, height: image.height };
  }

  it("draws one key-sized image when not animated", async () => {
    const rendered = await renderFramedAvatar(avatar, animatedFrame, { animated: false });

    expect(rendered.images).toHaveLength(1);
    expect(rendered.frameDelayMs).toBe(0);
    expect(decode(rendered.images[0])).toEqual({ width: 144, height: 144 });
  });

  it("draws every frame of the animation", async () => {
    const rendered = await renderFramedAvatar(avatar, animatedFrame, { animated: true });

    expect(rendered.images).toHaveLength(3);
    expect(rendered.frameDelayMs).toBe(200);
    expect(new Set(rendered.images).size).toBe(3);
  });

  it("treats a still frame as not animated", async () => {
    const stillFrame = UPNG.encode([pixels(3)], SIZE, SIZE, 0);

    const rendered = await renderFramedAvatar(avatar, stillFrame, { animated: true });

    expect(rendered.images).toHaveLength(1);
    expect(rendered.frameDelayMs).toBe(0);
  });
});
