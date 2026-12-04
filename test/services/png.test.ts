import UPNG from "upng-js";
import { describe, expect, it } from "vitest";
import { encodePng } from "../../src/services/png";

describe("encodePng", () => {
  it("keeps every pixel, transparency included", () => {
    const rgba = Uint8Array.from({ length: 5 * 3 * 4 }, (_, i) => (i * 37) % 256);

    const png = encodePng(rgba, 5, 3);
    const image = UPNG.decode(png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) as ArrayBuffer);

    expect([image.width, image.height]).toEqual([5, 3]);
    expect(new Uint8Array(UPNG.toRGBA8(image)[0])).toEqual(rgba);
  });
});
