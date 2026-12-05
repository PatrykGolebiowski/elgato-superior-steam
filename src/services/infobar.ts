/**
 * What the Infobar of a Stream Deck Neo tells about Steam.
 */
export type InfobarState =
  | {
      type: "playing";
      appId: string;
      accountId: number;
      name: string;
      icon: string | null;
      since: Date;
      /** What the game says the player is doing. */
      status: string | null;
    }
  | { type: "downloading"; appId: string; name: string; icon: string | null; progress: number | null }
  | { type: "idle"; lastPlayed: { name: string; icon: string | null; at: Date } | null };

/** A layout file of the plugin and the values to fill it with. */
export type InfobarView = { layout: string; feedback: Record<string, string | number> };

const FALLBACK_ICON = "imgs/actions/steam/app.svg";

/**
 * The time of day the way the user's region writes it, without "AM"/"PM": there is no room for it.
 */
export function formatClock(now: Date, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" })
    .formatToParts(now)
    .filter((part) => part.type !== "dayPeriod")
    .map((part) => part.value)
    .join("")
    .trim();
}

export function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60000));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function formatAgo(ms: number): string {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;

  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

/** A part of the date in the user's language, starting with a capital: it stands on its own. */
function formatDate(now: Date, options: Intl.DateTimeFormatOptions): string {
  const text = new Intl.DateTimeFormat(undefined, options).format(now);
  return text.charAt(0).toLocaleUpperCase() + text.slice(1);
}

export function infobarView(state: InfobarState, now: Date): InfobarView {
  const clock = formatClock(now);

  switch (state.type) {
    case "playing":
      return {
        layout: "layouts/playing.json",
        feedback: {
          icon: state.icon ?? FALLBACK_ICON,
          name: state.name,
          status: state.status ?? "",
          session: formatDuration(now.getTime() - state.since.getTime()),
          clock,
        },
      };
    case "downloading": {
      const percent = Math.floor((state.progress ?? 0) * 100);
      return {
        layout: "layouts/downloading.json",
        feedback: {
          icon: state.icon ?? FALLBACK_ICON,
          name: state.name,
          percent: state.progress === null ? "" : `${percent}%`,
          bar: percent,
        },
      };
    }
    case "idle":
      if (state.lastPlayed === null) {
        return {
          layout: "layouts/clock.json",
          feedback: {
            clock,
            weekday: formatDate(now, { weekday: "long" }),
            date: formatDate(now, { day: "numeric", month: "long" }),
          },
        };
      }
      return {
        layout: "layouts/last-played.json",
        feedback: {
          icon: state.lastPlayed.icon ?? FALLBACK_ICON,
          name: state.lastPlayed.name,
          ago: `Last played ${formatAgo(now.getTime() - state.lastPlayed.at.getTime())}`,
          clock,
        },
      };
  }
}
