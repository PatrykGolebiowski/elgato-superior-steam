import type { AppUpdateState } from "./steam-content";

export interface CompositeOptions {
  grayscale?: boolean;
  /**
   * What Steam is doing about the app's update. `pending` draws a badge;
   * `updating` and `paused` draw the icon in gray, filling up with its colours
   * from the bottom like water as the download progresses.
   */
  updateState?: AppUpdateState;
  /** Download progress from 0 to 1, for `updating` and `paused`. */
  progress?: number | null;
  /** Where the wave on the water is in its cycle, from 0 to 1 (animates `updating`). */
  wavePhase?: number;
}

// Stream Deck key icon size
const ICON_SIZE = 144;

const BADGE_GRAY = "#3d4450";

const DOWNLOAD_SYMBOL = '<path d="M116 16v15M109 25l7 7 7-7M108 39h16"/>';
const PAUSE_SYMBOL = '<path d="M110.5 20v16M121.5 20v16"/>';

const GRAYSCALE_FILTER = `
    <filter id="grayscale">
      <feColorMatrix type="saturate" values="0"/>
    </filter>`;

function badge(symbol: string): string {
  return `
  <circle cx="116" cy="28" r="21" fill="${BADGE_GRAY}" stroke="#000" stroke-opacity="0.5" stroke-width="2"/>
  <g fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round">${symbol}</g>`;
}

const WAVE_HEIGHT = 4;
const WAVE_LENGTH = 72;
const WAVE_STEP = 6;

/**
 * The water's surface as path commands from the left to the right edge.
 * `level` is its mean height (y), `phase` where the wave is in its cycle (0 to 1).
 */
function waterSurface(level: number, phase: number): string {
  const points: string[] = [];
  for (let x = 0; x <= ICON_SIZE; x += WAVE_STEP) {
    const y = level + WAVE_HEIGHT * Math.sin(2 * Math.PI * (x / WAVE_LENGTH - phase));
    points.push(`${x} ${y.toFixed(1)}`);
  }
  return `M${points.join("L")}`;
}

/**
 * Text that stays readable on any icon: white with a dark outline.
 */
function outlinedText(text: string, y: number, size: number): string {
  const attributes = `x="${ICON_SIZE / 2}" y="${y}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="${size}" font-weight="bold"`;
  return `
  <text ${attributes} fill="none" stroke="#000" stroke-opacity="0.75" stroke-width="7" stroke-linejoin="round">${text}</text>
  <text ${attributes} fill="#fff">${text}</text>`;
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
  const surface = waterSurface(level, updateState === "updating" ? wavePhase : 0);

  const percent = known ? outlinedText(`${Math.floor(share * 100)}%`, 86, 40) : "";
  const paused = updateState === "paused" ? badge(PAUSE_SYMBOL) : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}">
  <defs>${GRAYSCALE_FILTER}
    <clipPath id="water">
      <path d="${surface}L${ICON_SIZE} ${ICON_SIZE}L0 ${ICON_SIZE}Z"/>
    </clipPath>
  </defs>
  <image href="${iconBase64}" width="${ICON_SIZE}" height="${ICON_SIZE}" filter="url(#grayscale)"/>
  <rect width="${ICON_SIZE}" height="${ICON_SIZE}" fill="#000" fill-opacity="0.45"/>
  <image href="${iconBase64}" width="${ICON_SIZE}" height="${ICON_SIZE}" clip-path="url(#water)"/>
  <path d="${surface}" fill="none" stroke="#fff" stroke-opacity="0.8" stroke-width="2.5" stroke-linecap="round"/>${percent}${paused}
</svg>`;
}

/**
 * Composites an app icon: optionally in gray, and with what Steam is doing
 * about the app's update drawn on it.
 * Returns a base64 data URI of the final SVG.
 */
export function compositeAppIcon(iconBase64: string, options: CompositeOptions = {}): string {
  const { grayscale = false, updateState = "none" } = options;

  let svg: string;
  if (updateState === "updating" || updateState === "paused") {
    svg = downloadIcon(iconBase64, options);
  } else {
    svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}">
  <defs>${grayscale ? GRAYSCALE_FILTER : ""}
  </defs>
  <image href="${iconBase64}" width="${ICON_SIZE}" height="${ICON_SIZE}" ${grayscale ? 'filter="url(#grayscale)"' : ""}/>${updateState === "pending" ? badge(DOWNLOAD_SYMBOL) : ""}
</svg>`;
  }

  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}
