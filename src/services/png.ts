import zlib from "zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FILTER_SUB = 1;

function chunk(type: string, data: Uint8Array): Buffer {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length, 0);
  result.write(type, 4, "latin1");
  result.set(data, 8);
  result.writeUInt32BE(zlib.crc32(result.subarray(4, data.length + 8)), data.length + 8);
  return result;
}

/**
 * Encode RGBA pixels as a PNG. Uses Node's own zlib, which makes it some twenty
 * times faster than UPNG: what an animation of over a hundred images needs.
 */
export function encodePng(rgba: Uint8Array, width: number, height: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8); // 8 bits per channel, RGBA, not interlaced

  // Every row stores the difference with the pixel to the left, which compresses better.
  const stride = width * 4;
  const rows = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const from = y * stride;
    const to = y * (stride + 1);
    rows[to] = FILTER_SUB;
    for (let i = 0; i < stride; i++) {
      rows[to + 1 + i] = rgba[from + i] - (i >= 4 ? rgba[from + i - 4] : 0);
    }
  }

  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(rows, { level: 3 })),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

export function toPngDataUri(rgba: Uint8Array, width: number, height: number): string {
  return `data:image/png;base64,${encodePng(rgba, width, height).toString("base64")}`;
}
