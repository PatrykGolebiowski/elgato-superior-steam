import { GifWriter } from "omggif";
import UPNG from "upng-js";
import { describe, expect, it } from "vitest";
import {
  blendOver,
  decodeGif,
  frameAt,
  planTimeline,
  renderFramedAvatar,
  resizeRgba,
} from "../../src/services/steam-profile";

const delays = (count: number, delayMs: number): number[] => Array.from({ length: count }, () => delayMs);

describe("planTimeline", () => {
  it("draws every frame of a 30 fps animation", () => {
    const { times, frameDelayMs } = planTimeline([delays(180, 33)]);

    expect(times).toHaveLength(180);
    expect(frameDelayMs).toBe(33);
    expect(times.slice(0, 3)).toEqual([0, 33, 66]);
  });

  it("plays an animation that is faster than 30 fps at 30 fps", () => {
    const { times, frameDelayMs } = planTimeline([delays(120, 16)]);

    expect(frameDelayMs).toBe(33);
    expect(times).toHaveLength(58); // 1920 ms
  });

  it("keeps the pace of a slow animation", () => {
    expect(planTimeline([delays(4, 250)])).toEqual({ times: [0, 250, 500, 750], frameDelayMs: 250 });
  });

  it("limits how many images a long animation takes", () => {
    const { times, frameDelayMs } = planTimeline([delays(900, 33)]);

    expect(times).toHaveLength(180);
    expect(frameDelayMs).toBe(165);
  });

  it("covers the longest of several animations", () => {
    // an avatar of 3.3 s and a frame of 5 s
    const { times, frameDelayMs } = planTimeline([delays(100, 33), delays(125, 40)]);

    expect(frameDelayMs).toBe(33);
    expect(times).toHaveLength(152);
  });

  it("treats still images as one moment", () => {
    expect(planTimeline([[0], []])).toEqual({ times: [0], frameDelayMs: 0 });
    expect(planTimeline([])).toEqual({ times: [0], frameDelayMs: 0 });
  });
});

describe("frameAt", () => {
  it("finds the frame showing at a moment", () => {
    const track = [30, 40, 30];

    expect(frameAt(track, 0)).toBe(0);
    expect(frameAt(track, 29)).toBe(0);
    expect(frameAt(track, 30)).toBe(1);
    expect(frameAt(track, 69)).toBe(1);
    expect(frameAt(track, 70)).toBe(2);
  });

  it("repeats an animation that is shorter than the timeline", () => {
    expect(frameAt([30, 40, 30], 100)).toBe(0);
    expect(frameAt([30, 40, 30], 135)).toBe(1);
  });

  it("stays on the only frame of a still image", () => {
    expect(frameAt([0], 500)).toBe(0);
    expect(frameAt([], 500)).toBe(0);
  });
});

/**
 * A 16x16 GIF: frame 1 is all of palette colour 1, frame 2 only repaints the
 * top-left 8x8 with colour 2 (the rest is kept from frame 1).
 */
function twoFrameGif(): Uint8Array {
  const buffer = new Uint8Array(4096);
  const palette = [0x000000, 0xff0000, 0x00ff00, 0x0000ff];
  const writer = new GifWriter(buffer, 16, 16, { palette, loop: 0 });

  writer.addFrame(0, 0, 16, 16, new Uint8Array(16 * 16).fill(1), { delay: 4 });
  writer.addFrame(0, 0, 8, 8, new Uint8Array(8 * 8).fill(2), { delay: 20 });

  return buffer.subarray(0, writer.end());
}

describe("decodeGif", () => {
  it("gives every frame in full, with its delay", () => {
    const { width, height, frames, delays: frameDelays } = decodeGif(twoFrameGif());
    const pixel = (frame: Uint8Array, x: number, y: number): number[] => [
      ...frame.subarray((y * 16 + x) * 4, (y * 16 + x) * 4 + 4),
    ];

    expect([width, height]).toEqual([16, 16]);
    expect(frameDelays).toEqual([40, 200]);
    expect(frames).toHaveLength(2);

    expect(pixel(frames[0], 2, 2)).toEqual([255, 0, 0, 255]);
    expect(pixel(frames[1], 2, 2)).toEqual([0, 255, 0, 255]); // repainted
    expect(pixel(frames[1], 12, 12)).toEqual([255, 0, 0, 255]); // kept from frame 1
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

  it("animates an animated avatar inside the frame", async () => {
    const gif = twoFrameGif();
    const animatedAvatarGif = gif.buffer.slice(gif.byteOffset, gif.byteOffset + gif.byteLength) as ArrayBuffer;
    const stillFrame = UPNG.encode([pixels(3)], SIZE, SIZE, 0);

    const rendered = await renderFramedAvatar(avatar, stillFrame, { animated: true, animatedAvatarGif });

    // 240 ms at the faster frame's 40 ms
    expect(rendered.frameDelayMs).toBe(40);
    expect(rendered.images).toHaveLength(6);
    expect(new Set(rendered.images).size).toBe(2);
    expect(rendered.images[0]).not.toBe(rendered.images[1]);
  });

  it("animates an animated avatar without a frame, filling the key", async () => {
    const gif = twoFrameGif();
    const animatedAvatarGif = gif.buffer.slice(gif.byteOffset, gif.byteOffset + gif.byteLength) as ArrayBuffer;

    const rendered = await renderFramedAvatar(avatar, null, { animated: true, animatedAvatarGif });

    expect(rendered.images).toHaveLength(6);
    expect(decode(rendered.images[0])).toEqual({ width: 144, height: 144 });
  });

  it("uses the still avatar when not animated", async () => {
    const gif = twoFrameGif();
    const animatedAvatarGif = gif.buffer.slice(gif.byteOffset, gif.byteOffset + gif.byteLength) as ArrayBuffer;

    const withGif = await renderFramedAvatar(avatar, animatedFrame, { animated: false, animatedAvatarGif });
    const without = await renderFramedAvatar(avatar, animatedFrame, { animated: false });

    expect(withGif.images).toEqual(without.images);
  });
});
