import UPNG from "upng-js";

import type { AppUpdateState } from "./steam-content";
import { toPngDataUri } from "./png";
import { resizeRgba } from "./steam-profile";

export interface CompositeOptions {
  grayscale?: boolean;
  /**
   * What Steam is doing about the app's update. `pending` draws a badge;
   * `updating` and `paused` draw the icon in gray, filling up with its colours
   * from the bottom like water as the download progresses. `uninstalled` draws
   * the icon in gray and dark, with a crossed-out badge.
   */
  updateState?: AppUpdateState;
  /** Download progress from 0 to 1, for `updating` and `paused`. */
  progress?: number | null;
  /** Where the wave on the water is in its cycle, from 0 to 1 (animates `updating`). */
  wavePhase?: number;
  /** How far the key has been held to close the app, from 0 to 1; draws a ring that fills up. */
  holdProgress?: number;
}

// Stream Deck key icon size
const ICON_SIZE = 144;

const BADGE_GRAY = "#3d4450";

const DOWNLOAD_SYMBOL = '<path d="M116 16v15M109 25l7 7 7-7M108 39h16"/>';
const PAUSE_SYMBOL = '<path d="M110.5 20v16M121.5 20v16"/>';
const CROSS_SYMBOL = '<path d="M109.5 21.5l13 13M122.5 21.5l-13 13"/>';

// Background of a key whose app has no icon to show.
const NO_ICON_FILL = "#1b1f26";

const GRAYSCALE_FILTER = `
    <filter id="grayscale">
      <feColorMatrix type="saturate" values="0"/>
    </filter>`;

function badge(symbol: string): string {
  return `
  <circle cx="116" cy="28" r="21" fill="${BADGE_GRAY}" stroke="#000" stroke-opacity="0.5" stroke-width="2"/>
  <g fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round">${symbol}</g>`;
}

const HOLD_RING_RADIUS = 56;
const HOLD_RING_STEPS = 60;

/**
 * A ring that closes clockwise from the top, on a dimmed icon.
 */
function holdRing(progress: number): string {
  const centre = ICON_SIZE / 2;
  const steps = Math.round(Math.min(1, Math.max(0, progress)) * HOLD_RING_STEPS);
  const points = Array.from({ length: steps + 1 }, (_, step) => {
    const angle = (2 * Math.PI * step) / HOLD_RING_STEPS;
    const x = centre + HOLD_RING_RADIUS * Math.sin(angle);
    const y = centre - HOLD_RING_RADIUS * Math.cos(angle);
    return `${x.toFixed(1)} ${y.toFixed(1)}`;
  });

  return `
  <rect width="${ICON_SIZE}" height="${ICON_SIZE}" fill="#000" fill-opacity="0.55"/>
  <g fill="none" stroke-width="10" stroke-linecap="round" stroke-linejoin="round">
    <circle cx="${centre}" cy="${centre}" r="${HOLD_RING_RADIUS}" stroke="#fff" stroke-opacity="0.25"/>
    <path d="M${points.join("L")}" stroke="#fff"/>
    <path d="M54 54l36 36M90 54l-36 36" stroke="#fff"/>
  </g>`;
}

const WAVE_HEIGHT = 4;
const WAVE_LENGTH = 72;

// How much of its brightness the part of the icon above the water keeps.
const DIMMED_BRIGHTNESS = 0.55;
// The water's surface is drawn as a light line of this thickness and strength.
const SURFACE_LINE_WIDTH = 2.5;
const SURFACE_LINE_OPACITY = 0.8;

/**
 * The height (y) of the water's surface at `x`. `level` is its mean height,
 * `phase` where the wave is in its cycle (0 to 1).
 */
function surfaceAt(x: number, level: number, phase: number): number {
  return level + WAVE_HEIGHT * Math.sin(2 * Math.PI * (x / WAVE_LENGTH - phase));
}

type IconPixels = { colour: Uint8Array; dimmed: Uint8Array };

// Decoded, key-sized icons of the apps being downloaded (very few at a time).
const iconPixels = new Map<string, IconPixels | null>();
const MAX_DECODED_ICONS = 8;

/**
 * The key-sized pixels of a PNG icon, in colour and as the gray, dimmed version
 * shown above the water. `null` for an icon that is not a PNG.
 */
function decodeIcon(iconBase64: string): IconPixels | null {
  const cached = iconPixels.get(iconBase64);
  if (cached !== undefined) return cached;

  let pixels: IconPixels | null = null;
  const prefix = "data:image/png;base64,";
  if (iconBase64.startsWith(prefix)) {
    try {
      const png = Buffer.from(iconBase64.slice(prefix.length), "base64");
      const image = UPNG.decode(png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) as ArrayBuffer);
      const rgba = new Uint8Array(UPNG.toRGBA8(image)[0]);
      const colour = resizeRgba(rgba, image.width, image.height, ICON_SIZE, ICON_SIZE);

      const dimmed = new Uint8Array(colour.length);
      for (let i = 0; i < colour.length; i += 4) {
        const luminance = 0.299 * colour[i] + 0.587 * colour[i + 1] + 0.114 * colour[i + 2];
        const value = Math.round(luminance * DIMMED_BRIGHTNESS);
        dimmed[i] = dimmed[i + 1] = dimmed[i + 2] = value;
        dimmed[i + 3] = colour[i + 3];
      }

      pixels = { colour, dimmed };
    } catch {
      pixels = null; // not an image UPNG can read
    }
  }

  if (iconPixels.size >= MAX_DECODED_ICONS) iconPixels.clear();
  iconPixels.set(iconBase64, pixels);
  return pixels;
}

/**
 * Draw the icon filling up: gray and dimmed above the water's surface, in
 * colour below it, with the surface as a light line. Returns RGBA pixels.
 *
 * This is drawn pixel by pixel rather than left to the SVG: Stream Deck does
 * not clip an image to a shape, so it would show the icon in colour all over.
 */
export function renderWaterFill(icon: IconPixels, level: number, phase: number): Uint8Array {
  const { colour, dimmed } = icon;
  const result = new Uint8Array(colour.length);

  for (let x = 0; x < ICON_SIZE; x++) {
    const surface = surfaceAt(x, level, phase);

    for (let y = 0; y < ICON_SIZE; y++) {
      const i = (y * ICON_SIZE + x) * 4;
      // 0 above the surface, 1 below it, in between on the pixel it crosses
      const under = Math.min(1, Math.max(0, y + 0.5 - surface));
      // 1 on the surface line, fading out at its edges
      const line =
        Math.min(1, Math.max(0, SURFACE_LINE_WIDTH / 2 + 0.5 - Math.abs(y + 0.5 - surface))) * SURFACE_LINE_OPACITY;

      for (let c = 0; c < 3; c++) {
        const filled = dimmed[i + c] * (1 - under) + colour[i + c] * under;
        result[i + c] = Math.round(filled * (1 - line) + 255 * line);
      }
      result[i + 3] = Math.max(colour[i + 3], Math.round(255 * line));
    }
  }

  return result;
}

/**
 * The download progress as text, on a dark plate so it reads on any icon.
 */
function percentLabel(percent: number): string {
  const text = `${percent}%`;
  const width = 30 + text.length * 22;
  return `
  <rect x="${(ICON_SIZE - width) / 2}" y="48" width="${width}" height="48" rx="12" fill="#000" fill-opacity="0.6"/>
  <text x="${ICON_SIZE / 2}" y="85" text-anchor="middle" font-family="Arial" font-size="38" font-weight="700" fill="#fff">${text}</text>`;
}

/**
 * An app being downloaded: the icon in gray and dimmed, with its colours rising
 * from the bottom up to the download progress, and the percentage on top.
 */
function downloadIcon(iconBase64: string, options: CompositeOptions): string {
  const { updateState, progress, wavePhase = 0 } = options;
  const known = typeof progress === "number";
  const share = known ? Math.min(1, Math.max(0, progress)) : 0;

  // Even at 0% a sliver of water shows, so the key reads as "filling up".
  const level = share >= 1 ? -2 * WAVE_HEIGHT : Math.min(ICON_SIZE * (1 - share), ICON_SIZE - WAVE_HEIGHT - 3);
  const phase = updateState === "updating" ? wavePhase : 0;

  let image = iconBase64;
  const pixels = decodeIcon(iconBase64);
  if (pixels) {
    image = toPngDataUri(renderWaterFill(pixels, level, phase), ICON_SIZE, ICON_SIZE);
  }
  // An icon that cannot be decoded (the small JPEG used offline) stays as it is,
  // with the percentage on it.

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}">
  <image href="${image}" width="${ICON_SIZE}" height="${ICON_SIZE}"/>${known ? percentLabel(Math.floor(share * 100)) : ""}${updateState === "paused" ? badge(PAUSE_SYMBOL) : ""}
</svg>`;
}

/**
 * An app that is not installed: its icon gray and dark, crossed out. Without an
 * icon, the badge on a dark key.
 */
function uninstalledIcon(iconBase64: string | null): string {
  // Darkened with a shape on top: Stream Deck draws shapes and the grayscale filter, but
  // other colour matrices are untested there.
  const picture = iconBase64
    ? `<image href="${iconBase64}" width="${ICON_SIZE}" height="${ICON_SIZE}" filter="url(#grayscale)"/>
  <rect width="${ICON_SIZE}" height="${ICON_SIZE}" fill="#000" fill-opacity="0.55"/>`
    : `<rect width="${ICON_SIZE}" height="${ICON_SIZE}" fill="${NO_ICON_FILL}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}">
  <defs>${GRAYSCALE_FILTER}
  </defs>
  ${picture}${badge(CROSS_SYMBOL)}
</svg>`;
}

/**
 * Composites an app icon: optionally in gray, and with what Steam is doing
 * about the app's update drawn on it. Only an app that is not installed may
 * have no icon (`null`).
 * Returns a base64 data URI of the final SVG.
 */
export function compositeAppIcon(iconBase64: string | null, options: CompositeOptions = {}): string {
  const { grayscale = false, updateState = "none", holdProgress } = options;

  let svg: string;
  if (updateState === "uninstalled" || !iconBase64) {
    svg = uninstalledIcon(iconBase64);
  } else if (holdProgress === undefined && (updateState === "updating" || updateState === "paused")) {
    svg = downloadIcon(iconBase64, options);
  } else {
    svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}">
  <defs>${grayscale ? GRAYSCALE_FILTER : ""}
  </defs>
  <image href="${iconBase64}" width="${ICON_SIZE}" height="${ICON_SIZE}" ${grayscale ? 'filter="url(#grayscale)"' : ""}/>${updateState === "pending" ? badge(DOWNLOAD_SYMBOL) : ""}${holdProgress === undefined ? "" : holdRing(holdProgress)}
</svg>`;
  }

  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}
