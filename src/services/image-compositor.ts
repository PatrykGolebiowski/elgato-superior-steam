import type { AppUpdateState } from "./steam-content";

export interface CompositeOptions {
  grayscale?: boolean;
  /** Draws a badge for an app that needs, is getting, or has paused an update. */
  updateState?: AppUpdateState;
  /** Download progress from 0 to 1, drawn as a bar while the app has an update badge. */
  progress?: number | null;
}

// Stream Deck key icon size
const ICON_SIZE = 144;

const BADGE_BLUE = "#1a9fff";
const BADGE_GRAY = "#3d4450";

const DOWNLOAD_SYMBOL = '<path d="M116 16v15M109 25l7 7 7-7M108 39h16"/>';
const PAUSE_SYMBOL = '<path d="M110.5 20v16M121.5 20v16"/>';

function updateBadge(state: AppUpdateState, progress: number | null | undefined): string {
  if (state === "none") return "";

  const color = state === "updating" ? BADGE_BLUE : BADGE_GRAY;
  const symbol = state === "paused" ? PAUSE_SYMBOL : DOWNLOAD_SYMBOL;

  let bar = "";
  if (state !== "pending" && typeof progress === "number") {
    const width = Math.round(120 * Math.min(1, Math.max(0, progress)));
    bar = `
  <rect x="12" y="124" width="120" height="10" rx="5" fill="#000" fill-opacity="0.7"/>
  <rect x="12" y="124" width="${width}" height="10" rx="5" fill="${color === BADGE_GRAY ? "#9aa4b1" : color}"/>`;
  }

  return `
  <circle cx="116" cy="28" r="21" fill="${color}" stroke="#000" stroke-opacity="0.5" stroke-width="2"/>
  <g fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round">${symbol}</g>${bar}`;
}

/**
 * Composites an app icon with an optional grayscale filter and update badge.
 * Returns a base64 data URI of the final SVG.
 */
export function compositeAppIcon(iconBase64: string, options: CompositeOptions = {}): string {
  const { grayscale = false, updateState = "none", progress } = options;

  let filterDefs = "";
  let imageFilter = "";

  if (grayscale) {
    filterDefs = `
    <filter id="grayscale">
      <feColorMatrix type="saturate" values="0"/>
    </filter>`;
    imageFilter = 'filter="url(#grayscale)"';
  }

  const compositeSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}">
  <defs>${filterDefs}
  </defs>
  <image href="${iconBase64}" width="${ICON_SIZE}" height="${ICON_SIZE}" ${imageFilter}/>${updateBadge(updateState, progress)}
</svg>`;

  const base64 = Buffer.from(compositeSvg).toString("base64");
  return `data:image/svg+xml;base64,${base64}`;
}
