import streamDeck from "@elgato/streamdeck";
import jpeg from "jpeg-js";
import { GifReader } from "omggif";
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
// How long an answer about the equipped items is trusted before Steam is asked again.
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

/** A profile item Steam serves as an image file. */
type ItemEntry = { bytes: ArrayBuffer | null; imagePath: string | null };
type CacheEntry = { frame: ItemEntry; animatedAvatar: ItemEntry; fetchedAt: number };

/**
 * The profile items an account has equipped that show on its avatar, as the
 * files Steam serves: the avatar frame (a PNG, animated or not) and the animated
 * avatar (a GIF). `null` for an item the account does not have.
 */
export type EquippedItems = { frame: ArrayBuffer | null; animatedAvatar: ArrayBuffer | null };

const cache = new Map<string, CacheEntry>();
const pending = new Map<string, Promise<EquippedItems>>();

/**
 * Plan how to play animations together as one: the moments (in milliseconds
 * from the start) at which an image is drawn, and how long each is shown.
 * `tracks` holds the frame delays of each animation; the shorter ones repeat
 * within the longest. Plays no faster than `MIN_FRAME_DELAY_MS` per image and
 * keeps to `MAX_FRAMES` images. Nothing animated gives one moment and a delay of 0.
 */
export function planTimeline(tracks: number[][]): { times: number[]; frameDelayMs: number } {
  const animated = tracks.filter((delays) => delays.length > 1);
  if (animated.length === 0) return { times: [0], frameDelayMs: 0 };

  const duration = Math.max(...animated.map((delays) => delays.reduce((sum, delay) => sum + delay, 0)));
  const fastest = Math.min(...animated.map((delays) => Math.min(...delays)));
  const frameDelayMs = Math.max(MIN_FRAME_DELAY_MS, fastest, Math.ceil(duration / MAX_FRAMES));
  const count = Math.max(1, Math.round(duration / frameDelayMs));

  return { times: Array.from({ length: count }, (_, i) => i * frameDelayMs), frameDelayMs };
}

/**
 * Which frame of an animation with the given frame delays shows at `timeMs`;
 * the animation repeats when the time runs past its end.
 */
export function frameAt(delays: number[], timeMs: number): number {
  const duration = delays.reduce((sum, delay) => sum + delay, 0);
  if (delays.length <= 1 || duration <= 0) return 0;

  let time = timeMs % duration;
  for (let i = 0; i < delays.length; i++) {
    if (time < delays[i]) return i;
    time -= delays[i];
  }
  return delays.length - 1;
}

type DecodedAnimation = { width: number; height: number; frames: Uint8Array[]; delays: number[] };

// A GIF frame without a usable delay is shown this long, as browsers do.
const DEFAULT_GIF_DELAY_MS = 100;

/**
 * Decode a GIF into full RGBA frames (each frame of a GIF only holds what
 * changed since the one before) and their delays in milliseconds.
 */
export function decodeGif(gif: Uint8Array): DecodedAnimation {
  const reader = new GifReader(gif);
  const { width, height } = reader;
  const canvas = new Uint8Array(width * height * 4);
  const frames: Uint8Array[] = [];
  const delays: number[] = [];

  let previous: Uint8Array | null = null;
  for (let i = 0; i < reader.numFrames(); i++) {
    const info = reader.frameInfo(i);

    // What the frame before asked to be done with its area once it was shown.
    if (i > 0) {
      const before = reader.frameInfo(i - 1);
      if (before.disposal === 2) {
        for (let y = before.y; y < before.y + before.height; y++) {
          canvas.fill(0, (y * width + before.x) * 4, (y * width + before.x + before.width) * 4);
        }
      } else if (before.disposal === 3 && previous) {
        canvas.set(previous);
      }
    }
    if (info.disposal === 3) previous = canvas.slice();

    reader.decodeAndBlitFrameRGBA(i, canvas);
    frames.push(canvas.slice());
    delays.push(info.delay > 1 ? info.delay * 10 : DEFAULT_GIF_DELAY_MS);
  }

  return { width, height, frames, delays };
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
 * Draw an avatar with its avatar frame around it. Both may be animated: the
 * frame when its PNG is, the avatar when the account's animated avatar (a GIF)
 * is passed. Without a frame the avatar fills the key.
 *
 * Every image is a finished key-sized PNG: Stream Deck only has to show it,
 * which is what makes a smooth animation affordable. With `animated: false`
 * only one image is drawn, from the still avatar and the frame's first frame.
 *
 * Drawing a full animation takes a second or two, so the work is spread out
 * to keep the plugin responsive meanwhile.
 */
export async function renderFramedAvatar(
  avatarPng: Uint8Array,
  framePng: ArrayBuffer | null,
  options: { animated: boolean; animatedAvatarGif?: ArrayBuffer | null },
): Promise<FramedAvatar> {
  // With a frame, the avatar is inset on an otherwise transparent key-sized canvas.
  const avatarSize = framePng ? Math.round(ICON_SIZE / FRAME_TO_AVATAR_RATIO) : ICON_SIZE;
  const offset = Math.round((ICON_SIZE - avatarSize) / 2);

  let avatar: DecodedAnimation;
  if (options.animated && options.animatedAvatarGif) {
    avatar = decodeGif(new Uint8Array(options.animatedAvatarGif));
  } else {
    const image = UPNG.decode(toArrayBuffer(avatarPng));
    avatar = {
      width: image.width,
      height: image.height,
      frames: [new Uint8Array(UPNG.toRGBA8(image)[0])],
      delays: [0],
    };
  }

  let frame: DecodedAnimation | null = null;
  if (framePng) {
    const image = UPNG.decode(framePng);
    const pixels = UPNG.toRGBA8(image);
    const count = options.animated ? pixels.length : 1;
    frame = {
      width: image.width,
      height: image.height,
      frames: pixels.slice(0, count).map((buffer) => new Uint8Array(buffer)),
      // APNG frames without a delay are shown as fast as browsers allow, like GIFs.
      delays: image.frames.slice(0, count).map((info) => (info.delay > 0 ? info.delay : DEFAULT_GIF_DELAY_MS)),
    };
    if (frame.delays.length < frame.frames.length) frame.delays = frame.frames.map(() => 0);
  }

  // Each source frame is resized once, however often the timeline shows it.
  const avatarCanvases = new Map<number, Uint8Array>();
  const avatarCanvas = (index: number): Uint8Array => {
    let canvas = avatarCanvases.get(index);
    if (!canvas) {
      const inset = resizeRgba(avatar.frames[index], avatar.width, avatar.height, avatarSize, avatarSize);
      canvas = new Uint8Array(ICON_SIZE * ICON_SIZE * 4);
      for (let y = 0; y < avatarSize; y++) {
        const row = inset.subarray(y * avatarSize * 4, (y + 1) * avatarSize * 4);
        canvas.set(row, ((y + offset) * ICON_SIZE + offset) * 4);
      }
      avatarCanvases.set(index, canvas);
    }
    return canvas;
  };

  const frameOverlays = new Map<number, Uint8Array>();
  const frameOverlay = (source: DecodedAnimation, index: number): Uint8Array => {
    let overlay = frameOverlays.get(index);
    if (!overlay) {
      overlay = resizeRgba(source.frames[index], source.width, source.height, ICON_SIZE, ICON_SIZE);
      frameOverlays.set(index, overlay);
    }
    return overlay;
  };

  const timeline = planTimeline([avatar.delays, frame?.delays ?? []]);

  const images: string[] = [];
  for (const time of timeline.times) {
    const canvas = avatarCanvas(frameAt(avatar.delays, time));
    const drawn = frame ? blendOver(canvas, frameOverlay(frame, frameAt(frame.delays, time))) : canvas;
    images.push(toPngDataUri(drawn, ICON_SIZE, ICON_SIZE));

    await new Promise((resolve) => setImmediate(resolve));
  }

  return { images, frameDelayMs: images.length > 1 ? timeline.frameDelayMs : 0 };
}

type EquippedItemsResponse = {
  response?: { avatar_frame?: { image_small?: string }; animated_avatar?: { image_small?: string } };
};

/**
 * Get the file of an equipped item, unless it is the one we already have.
 */
async function fetchItem(imagePath: string | undefined, extension: string, previous: ItemEntry): Promise<ItemEntry> {
  if (!imagePath) return { bytes: null, imagePath: null }; // not equipped

  // The path comes from the network; only accept the shape Steam uses.
  if (!new RegExp(`^items/\\d+/[0-9a-f]+\\.${extension}$`, "i").test(imagePath)) {
    throw new Error("Unexpected profile item path");
  }

  if (previous.bytes && previous.imagePath === imagePath) return previous; // still the same item

  const response = await fetch(`${COMMUNITY_ASSETS_URL}${imagePath}`, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Profile item download answered ${response.status}`);
  }

  return { bytes: await response.arrayBuffer(), imagePath };
}

const NOTHING: ItemEntry = { bytes: null, imagePath: null };

/**
 * Ask Steam which avatar frame and animated avatar an account has equipped and get their files.
 */
async function fetchEquippedItems(steamId64: string, previous: CacheEntry | undefined): Promise<CacheEntry> {
  const itemsResponse = await fetch(`${EQUIPPED_ITEMS_URL}?steamid=${encodeURIComponent(steamId64)}`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!itemsResponse.ok) {
    throw new Error(`Steam API answered ${itemsResponse.status}`);
  }

  const items = ((await itemsResponse.json()) as EquippedItemsResponse).response;
  const [frame, animatedAvatar] = await Promise.all([
    fetchItem(items?.avatar_frame?.image_small, "png", previous?.frame ?? NOTHING),
    fetchItem(items?.animated_avatar?.image_small, "gif", previous?.animatedAvatar ?? NOTHING),
  ]);

  return { frame, animatedAvatar, fetchedAt: Date.now() };
}

/**
 * The avatar frame and animated avatar an account has equipped, or `null` for
 * each it does not have or that cannot be fetched (offline, ...).
 *
 * Results are kept in memory; Steam is asked again after a while, or at once
 * with `recheck`, so an item changed on Steam is picked up. As long as an item
 * is the same, the very same buffer is returned for it.
 */
export function getEquippedItems(steamId64: string, options: { recheck?: boolean } = {}): Promise<EquippedItems> {
  if (!/^\d+$/.test(steamId64)) return Promise.resolve({ frame: null, animatedAvatar: null });

  const cached = cache.get(steamId64);
  if (cached && !options.recheck && Date.now() - cached.fetchedAt < RECHECK_AFTER_MS) {
    return Promise.resolve({ frame: cached.frame.bytes, animatedAvatar: cached.animatedAvatar.bytes });
  }

  const running = pending.get(steamId64);
  if (running) return running;

  const request = fetchEquippedItems(steamId64, cached)
    .catch((error): CacheEntry => {
      streamDeck.logger.warn(`[SteamProfile] Failed to get the equipped profile items: ${error}`);
      // Offline, ...: keep showing what we have.
      return {
        frame: cached?.frame ?? NOTHING,
        animatedAvatar: cached?.animatedAvatar ?? NOTHING,
        fetchedAt: Date.now(),
      };
    })
    .then((entry) => {
      cache.set(steamId64, entry);
      pending.delete(steamId64);
      return { frame: entry.frame.bytes, animatedAvatar: entry.animatedAvatar.bytes };
    });

  pending.set(steamId64, request);
  return request;
}

/**
 * The avatar frame an account has equipped (see `getEquippedItems`).
 */
export async function getAvatarFrame(
  steamId64: string,
  options: { recheck?: boolean } = {},
): Promise<ArrayBuffer | null> {
  return (await getEquippedItems(steamId64, options)).frame;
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
