import streamDeck from "@elgato/streamdeck";
import UPNG from "upng-js";

/**
 * The avatar frame a Steam account has equipped, decoded into still images.
 */
export type AvatarFrame = {
  /** Frames as PNG data URIs; a single entry for a frame that is not animated. */
  frames: string[];
  /** Time each entry of `frames` is shown, in milliseconds. */
  frameDelayMs: number;
};

const EQUIPPED_ITEMS_URL = "https://api.steampowered.com/IPlayerService/GetProfileItemsEquipped/v1/";
const COMMUNITY_ASSETS_URL = "https://shared.fastly.steamstatic.com/community_assets/images/";

const REQUEST_TIMEOUT_MS = 5000;
// Animated frames are a few megabytes.
const DOWNLOAD_TIMEOUT_MS = 20000;
// Do not ask again right away for an account without a frame, or while offline.
const RETRY_AFTER_MS = 10 * 60 * 1000;

// Steam animates frames at 30 fps; a key is redrawn by sending it a whole image,
// so the animation is thinned out to about this rate.
const TARGET_FRAME_DELAY_MS = 100;
const MAX_FRAMES = 90;

type CacheEntry = { frame: AvatarFrame | null; fetchedAt: number };

const cache = new Map<string, CacheEntry>();
const pending = new Map<string, Promise<AvatarFrame | null>>();

/**
 * Pick which frames of an animation to keep so it plays at about `TARGET_FRAME_DELAY_MS`
 * per frame, and how long each kept frame is shown.
 */
export function thinOutFrames(frameCount: number, delayMs: number): { indexes: number[]; frameDelayMs: number } {
  if (frameCount <= 1) {
    return { indexes: frameCount === 1 ? [0] : [], frameDelayMs: 0 };
  }

  const delay = delayMs > 0 ? delayMs : TARGET_FRAME_DELAY_MS;
  let step = Math.max(1, Math.round(TARGET_FRAME_DELAY_MS / delay));
  // A very long animation is thinned out further rather than held in memory in full.
  step = Math.max(step, Math.ceil(frameCount / MAX_FRAMES));

  const indexes: number[] = [];
  for (let i = 0; i < frameCount; i += step) {
    indexes.push(i);
  }

  return { indexes, frameDelayMs: delay * step };
}

/**
 * Decode a (possibly animated) PNG into still PNG data URIs.
 *
 * Encoding the frames of a real avatar frame takes a second or two, so the
 * work is spread out to keep the plugin responsive meanwhile.
 */
export async function decodeAvatarFrame(png: ArrayBuffer): Promise<AvatarFrame | null> {
  const image = UPNG.decode(png);
  const rgbaFrames = UPNG.toRGBA8(image);
  if (rgbaFrames.length === 0) return null;

  const { indexes, frameDelayMs } = thinOutFrames(rgbaFrames.length, image.frames[0]?.delay ?? 0);

  const frames: string[] = [];
  for (const index of indexes) {
    const rgba = new Uint8Array(rgbaFrames[index]);
    const pixels = rgba.buffer.slice(rgba.byteOffset, rgba.byteOffset + rgba.byteLength) as ArrayBuffer;
    const encoded = UPNG.encode([pixels], image.width, image.height, 0);
    frames.push(`data:image/png;base64,${Buffer.from(encoded).toString("base64")}`);

    await new Promise((resolve) => setImmediate(resolve));
  }

  return { frames, frameDelayMs };
}

async function fetchAvatarFrame(steamId64: string): Promise<AvatarFrame | null> {
  const itemsResponse = await fetch(`${EQUIPPED_ITEMS_URL}?steamid=${encodeURIComponent(steamId64)}`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!itemsResponse.ok) {
    throw new Error(`Steam API answered ${itemsResponse.status}`);
  }

  const items = (await itemsResponse.json()) as { response?: { avatar_frame?: { image_small?: string } } };
  const imagePath = items.response?.avatar_frame?.image_small;
  if (!imagePath) return null; // no frame equipped

  // The path comes from the network; only accept the shape Steam uses.
  if (!/^items\/\d+\/[0-9a-f]+\.png$/i.test(imagePath)) {
    throw new Error("Unexpected avatar frame path");
  }

  const imageResponse = await fetch(`${COMMUNITY_ASSETS_URL}${imagePath}`, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!imageResponse.ok) {
    throw new Error(`Avatar frame download answered ${imageResponse.status}`);
  }

  return decodeAvatarFrame(await imageResponse.arrayBuffer());
}

/**
 * The avatar frame an account has equipped, or `null` when it has none or it
 * cannot be fetched (offline, private profile, ...). Results are kept in memory.
 */
export function getAvatarFrame(steamId64: string): Promise<AvatarFrame | null> {
  if (!/^\d+$/.test(steamId64)) return Promise.resolve(null);

  const cached = cache.get(steamId64);
  if (cached && (cached.frame || Date.now() - cached.fetchedAt < RETRY_AFTER_MS)) {
    return Promise.resolve(cached.frame);
  }

  const running = pending.get(steamId64);
  if (running) return running;

  const request = fetchAvatarFrame(steamId64)
    .catch((error) => {
      streamDeck.logger.warn(`[SteamProfile] Failed to get the avatar frame: ${error}`);
      return null;
    })
    .then((frame) => {
      cache.set(steamId64, { frame, fetchedAt: Date.now() });
      pending.delete(steamId64);
      return frame;
    });

  pending.set(steamId64, request);
  return request;
}
