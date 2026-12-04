import streamDeck from "@elgato/streamdeck";
import jpeg from "jpeg-js";
import UPNG from "upng-js";

/**
 * An avatar with the account's avatar frame drawn around it, ready to show on a key.
 */
export type FramedAvatar = {
  /** PNG data URIs; a single entry when not animated. */
  images: string[];
  /** Time each entry of `images` is shown, in milliseconds (0 when not animated). */
  frameDelayMs: number;
};

const EQUIPPED_ITEMS_URL = "https://api.steampowered.com/IPlayerService/GetProfileItemsEquipped/v1/";
const COMMUNITY_ASSETS_URL = "https://shared.fastly.steamstatic.com/community_assets/images/";

const REQUEST_TIMEOUT_MS = 5000;
// Animated frames are a few megabytes.
const DOWNLOAD_TIMEOUT_MS = 20000;
// How long an answer about the equipped frame is trusted before Steam is asked again.
const RECHECK_AFTER_MS = 10 * 60 * 1000;

// Stream Deck key icon size
const ICON_SIZE = 144;
// Steam draws an avatar frame larger than the avatar it surrounds (224 px around 184 px).
const FRAME_TO_AVATAR_RATIO = 224 / 184;

// Steam animates frames at 30 fps, and so do we: every image is a small, ready-made
// PNG, so a key can take them at that rate. Faster sources are thinned out to this.
const MIN_FRAME_DELAY_MS = 33;
// Upper bound on the images kept in memory per avatar (6 s at 30 fps).
const MAX_FRAMES = 180;

type CacheEntry = { png: ArrayBuffer | null; imagePath: string | null; fetchedAt: number };

const cache = new Map<string, CacheEntry>();
const pending = new Map<string, Promise<ArrayBuffer | null>>();

/**
 * Pick which frames of an animation to keep so it plays no faster than
 * `MIN_FRAME_DELAY_MS` per frame and fits `MAX_FRAMES`, and how long each kept frame is shown.
 */
export function thinOutFrames(frameCount: number, delayMs: number): { indexes: number[]; frameDelayMs: number } {
  if (frameCount <= 1) {
    return { indexes: frameCount === 1 ? [0] : [], frameDelayMs: 0 };
  }

  const delay = delayMs > 0 ? delayMs : 100;
  let step = Math.max(1, Math.round(MIN_FRAME_DELAY_MS / delay));
  // A very long animation is thinned out further rather than held in memory in full.
  step = Math.max(step, Math.ceil(frameCount / MAX_FRAMES));

  const indexes: number[] = [];
  for (let i = 0; i < frameCount; i += step) {
    indexes.push(i);
  }

  return { indexes, frameDelayMs: delay * step };
}

/**
 * Resize RGBA pixels with bilinear interpolation (alpha-weighted).
 */
export function resizeRgba(
  source: Uint8Array,
  sourceWidth: number,
  sourceHeight: number,
  width: number,
  height: number,
): Uint8Array {
  const target = new Uint8Array(width * height * 4);
  const scaleX = sourceWidth / width;
  const scaleY = sourceHeight / height;

  for (let y = 0; y < height; y++) {
    const sy = Math.min(sourceHeight - 1, Math.max(0, (y + 0.5) * scaleY - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(sourceHeight - 1, y0 + 1);
    const wy = sy - y0;

    for (let x = 0; x < width; x++) {
      const sx = Math.min(sourceWidth - 1, Math.max(0, (x + 0.5) * scaleX - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(sourceWidth - 1, x0 + 1);
      const wx = sx - x0;

      const i00 = (y0 * sourceWidth + x0) * 4;
      const i10 = (y0 * sourceWidth + x1) * 4;
      const i01 = (y1 * sourceWidth + x0) * 4;
      const i11 = (y1 * sourceWidth + x1) * 4;
      const o = (y * width + x) * 4;

      // Weight every pixel by its alpha, so the (arbitrary) colour of transparent
      // pixels does not bleed into the edges of what is drawn next to them.
      const w00 = (1 - wx) * (1 - wy) * source[i00 + 3];
      const w10 = wx * (1 - wy) * source[i10 + 3];
      const w01 = (1 - wx) * wy * source[i01 + 3];
      const w11 = wx * wy * source[i11 + 3];
      const alpha = w00 + w10 + w01 + w11;

      if (alpha > 0) {
        for (let c = 0; c < 3; c++) {
          const sum = source[i00 + c] * w00 + source[i10 + c] * w10 + source[i01 + c] * w01 + source[i11 + c] * w11;
          target[o + c] = Math.round(sum / alpha);
        }
      }
      target[o + 3] = Math.round(alpha);
    }
  }

  return target;
}

/**
 * Draw `overlay` over `base` (both RGBA, same size) into a new buffer.
 */
export function blendOver(base: Uint8Array, overlay: Uint8Array): Uint8Array {
  const result = new Uint8Array(base.length);

  for (let i = 0; i < base.length; i += 4) {
    const overlayAlpha = overlay[i + 3] / 255;
    const baseAlpha = (base[i + 3] / 255) * (1 - overlayAlpha);
    const alpha = overlayAlpha + baseAlpha;

    if (alpha > 0) {
      for (let c = 0; c < 3; c++) {
        result[i + c] = Math.round((overlay[i + c] * overlayAlpha + base[i + c] * baseAlpha) / alpha);
      }
    }
    result[i + 3] = Math.round(alpha * 255);
  }

  return result;
}

function toPngDataUri(rgba: Uint8Array, width: number, height: number): string {
  const pixels = rgba.buffer.slice(rgba.byteOffset, rgba.byteOffset + rgba.byteLength) as ArrayBuffer;
  const encoded = UPNG.encode([pixels], width, height, 0);
  return `data:image/png;base64,${Buffer.from(encoded).toString("base64")}`;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/**
 * Draw an avatar with its (possibly animated) avatar frame around it.
 *
 * Every image is a finished key-sized PNG: Stream Deck only has to show it,
 * which is what makes a smooth animation affordable. With `animated: false`
 * only the first frame is drawn.
 *
 * Drawing a full animation takes a second or two, so the work is spread out
 * to keep the plugin responsive meanwhile.
 */
export async function renderFramedAvatar(
  avatarPng: Uint8Array,
  framePng: ArrayBuffer,
  options: { animated: boolean },
): Promise<FramedAvatar> {
  const avatarImage = UPNG.decode(toArrayBuffer(avatarPng));
  const avatarPixels = new Uint8Array(UPNG.toRGBA8(avatarImage)[0]);

  // The avatar, inset on an otherwise transparent key-sized canvas.
  const avatarSize = Math.round(ICON_SIZE / FRAME_TO_AVATAR_RATIO);
  const offset = Math.round((ICON_SIZE - avatarSize) / 2);
  const inset = resizeRgba(avatarPixels, avatarImage.width, avatarImage.height, avatarSize, avatarSize);
  const canvas = new Uint8Array(ICON_SIZE * ICON_SIZE * 4);
  for (let y = 0; y < avatarSize; y++) {
    const row = inset.subarray(y * avatarSize * 4, (y + 1) * avatarSize * 4);
    canvas.set(row, ((y + offset) * ICON_SIZE + offset) * 4);
  }

  const frameImage = UPNG.decode(framePng);
  const framePixels = UPNG.toRGBA8(frameImage);
  const thinned = thinOutFrames(framePixels.length, frameImage.frames[0]?.delay ?? 0);
  const indexes = options.animated ? thinned.indexes : thinned.indexes.slice(0, 1);

  const images: string[] = [];
  for (const index of indexes) {
    const frame = resizeRgba(
      new Uint8Array(framePixels[index]),
      frameImage.width,
      frameImage.height,
      ICON_SIZE,
      ICON_SIZE,
    );
    images.push(toPngDataUri(blendOver(canvas, frame), ICON_SIZE, ICON_SIZE));

    await new Promise((resolve) => setImmediate(resolve));
  }

  return { images, frameDelayMs: images.length > 1 ? thinned.frameDelayMs : 0 };
}

/**
 * Ask Steam which avatar frame an account has equipped and get its image.
 * The image is not downloaded again when it is the one in `previous`.
 */
async function fetchAvatarFrame(
  steamId64: string,
  previous: CacheEntry | undefined,
): Promise<{ png: ArrayBuffer | null; imagePath: string | null }> {
  const itemsResponse = await fetch(`${EQUIPPED_ITEMS_URL}?steamid=${encodeURIComponent(steamId64)}`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!itemsResponse.ok) {
    throw new Error(`Steam API answered ${itemsResponse.status}`);
  }

  const items = (await itemsResponse.json()) as { response?: { avatar_frame?: { image_small?: string } } };
  const imagePath = items.response?.avatar_frame?.image_small;
  if (!imagePath) return { png: null, imagePath: null }; // no frame equipped

  // The path comes from the network; only accept the shape Steam uses.
  if (!/^items\/\d+\/[0-9a-f]+\.png$/i.test(imagePath)) {
    throw new Error("Unexpected avatar frame path");
  }

  if (previous?.png && previous.imagePath === imagePath) {
    return { png: previous.png, imagePath }; // still the same frame
  }

  const imageResponse = await fetch(`${COMMUNITY_ASSETS_URL}${imagePath}`, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!imageResponse.ok) {
    throw new Error(`Avatar frame download answered ${imageResponse.status}`);
  }

  return { png: await imageResponse.arrayBuffer(), imagePath };
}

/**
 * The avatar frame an account has equipped, as the (possibly animated) PNG Steam
 * serves, or `null` when it has none or it cannot be fetched (offline, ...).
 *
 * Results are kept in memory; Steam is asked again after a while, or at once
 * with `recheck`, so a frame changed on Steam is picked up. As long as the
 * frame is the same, the very same buffer is returned.
 */
export function getAvatarFrame(steamId64: string, options: { recheck?: boolean } = {}): Promise<ArrayBuffer | null> {
  if (!/^\d+$/.test(steamId64)) return Promise.resolve(null);

  const cached = cache.get(steamId64);
  if (cached && !options.recheck && Date.now() - cached.fetchedAt < RECHECK_AFTER_MS) {
    return Promise.resolve(cached.png);
  }

  const running = pending.get(steamId64);
  if (running) return running;

  const request = fetchAvatarFrame(steamId64, cached)
    .catch((error) => {
      streamDeck.logger.warn(`[SteamProfile] Failed to get the avatar frame: ${error}`);
      // Offline, ...: keep showing the frame we have.
      return { png: cached?.png ?? null, imagePath: cached?.imagePath ?? null };
    })
    .then(({ png, imagePath }) => {
      cache.set(steamId64, { png, imagePath, fetchedAt: Date.now() });
      pending.delete(steamId64);
      return png;
    });

  pending.set(steamId64, request);
  return request;
}

const PROFILE_URL = "https://steamcommunity.com/profiles/";

type AvatarEntry = { image: string | null; url: string | null; fetchedAt: number };

const avatarCache = new Map<string, AvatarEntry>();
const pendingAvatars = new Map<string, Promise<string | null>>();

/**
 * The address of the avatar in a Steam profile's XML, or `null` when it has none
 * of the expected shape. The first `avatarFull` is the profile's own; the ones
 * after it belong to its groups.
 */
export function parseProfileAvatarUrl(profileXml: string): string | null {
  const url = /<avatarFull>\s*(?:<!\[CDATA\[)?\s*([^\]<\s]+)/.exec(profileXml)?.[1];
  // The address comes from the network; only accept Steam's avatar host.
  return url && /^https:\/\/avatars\.[a-z0-9-]+\.steamstatic\.com\/[0-9a-f]{40}_full\.jpg$/i.test(url) ? url : null;
}

/**
 * Turn the JPEG Steam serves for an avatar into the PNG data URI the keys work with.
 */
export function avatarJpegToPng(jpegBytes: Uint8Array): string {
  const { width, height, data } = jpeg.decode(jpegBytes, { useTArray: true, formatAsRGBA: true });
  return toPngDataUri(data, width, height);
}

async function fetchProfileAvatar(steamId64: string, previous: AvatarEntry | undefined): Promise<AvatarEntry> {
  const profileResponse = await fetch(`${PROFILE_URL}${encodeURIComponent(steamId64)}?xml=1`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!profileResponse.ok) {
    throw new Error(`Steam profile answered ${profileResponse.status}`);
  }

  const url = parseProfileAvatarUrl(await profileResponse.text());
  if (!url) {
    throw new Error("No avatar in the Steam profile");
  }
  if (previous?.image && previous.url === url) {
    return { ...previous, fetchedAt: Date.now() }; // still the same avatar
  }

  const imageResponse = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!imageResponse.ok) {
    throw new Error(`Avatar download answered ${imageResponse.status}`);
  }

  const image = avatarJpegToPng(new Uint8Array(await imageResponse.arrayBuffer()));
  return { image, url, fetchedAt: Date.now() };
}

/**
 * The avatar an account shows on its Steam profile right now, as a PNG data URI,
 * or `null` when it cannot be fetched (offline, ...).
 *
 * Steam's client keeps a copy of the avatar on disk, but does not always renew
 * it when the avatar changes; the profile is what is current. Results are kept
 * in memory; Steam is asked again after a while, or at once with `recheck`. As
 * long as the avatar is the same, the very same string is returned.
 */
export function getProfileAvatar(steamId64: string, options: { recheck?: boolean } = {}): Promise<string | null> {
  if (!/^\d+$/.test(steamId64)) return Promise.resolve(null);

  const cached = avatarCache.get(steamId64);
  if (cached && !options.recheck && Date.now() - cached.fetchedAt < RECHECK_AFTER_MS) {
    return Promise.resolve(cached.image);
  }

  const running = pendingAvatars.get(steamId64);
  if (running) return running;

  const request = fetchProfileAvatar(steamId64, cached)
    .catch((error): AvatarEntry => {
      streamDeck.logger.warn(`[SteamProfile] Failed to get the profile avatar: ${error}`);
      // Offline, ...: keep the avatar we have.
      return { image: cached?.image ?? null, url: cached?.url ?? null, fetchedAt: Date.now() };
    })
    .then((entry) => {
      avatarCache.set(steamId64, entry);
      pendingAvatars.delete(steamId64);
      return entry.image;
    });

  pendingAvatars.set(steamId64, request);
  return request;
}
