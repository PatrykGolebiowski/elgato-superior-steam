import fs from "fs/promises";

/**
 * Something Steam reported about game recording in `logs/streaming_log.txt`.
 *
 * - `session`: Steam started recording a game (`gameId`) or stopped (`null`).
 * - `recording`: a recording started or stopped. Steam keeps recording a game in the
 *   background (names starting with `bg_`) when it records always; otherwise only
 *   while the player records by hand.
 * - `clipSaving` / `clipSaved`: a clip is being written / was written.
 * - `disabled`: the player turned recording off for this game.
 */
export type RecordingEvent =
  | { type: "session"; gameId: string | null }
  | { type: "recording"; name: string; started: boolean }
  | { type: "clipSaving"; clip: string }
  | { type: "clipSaved" }
  | { type: "disabled"; gameId: string };

const patterns: [RegExp, (match: RegExpExecArray) => RecordingEvent][] = [
  [/\bStarting new game recording session for (\d+)/, (m) => ({ type: "session", gameId: m[1] })],
  [/\bStopped game recording session\b/, () => ({ type: "session", gameId: null })],
  [/\bGame Recording - game stopped\b/, () => ({ type: "session", gameId: null })],
  [
    /\bGame Recording - Recording (Started|Stopped) \[recording=([^\]]+)\]/,
    (m) => ({ type: "recording", name: m[2], started: m[1] === "Started" }),
  ],
  [/\bAttempting to save a clip to (\S+)/, (m) => ({ type: "clipSaving", clip: m[1] })],
  [/^\s*\.\.\.save successful\b/, () => ({ type: "clipSaved" })],
  [
    /\bwould start recording game (\d+), but recording for this game is disabled\b/,
    (m) => ({ type: "disabled", gameId: m[1] }),
  ],
];

/**
 * Parse one line of `streaming_log.txt`, e.g.
 *
 *   [2026-12-06 16:08:23][23248.69] Starting new game recording session for 632360
 *   [2026-12-06 16:08:23][23248.77] Game Recording - Recording Started [recording=bg_632360_20261206_150823]
 *   [2026-12-06 16:09:26][23311.89] Attempting to save a clip to clip_632360_20261206_150915 from background, ...
 *   [2026-12-06 16:09:27][23312.41]    ...save successful
 */
export function parseRecordingLogLine(line: string): RecordingEvent | null {
  // Drop the time stamps; "...save successful" is recognised by its indentation.
  const message = line.replace(/^\[[^\]]*\]\[[^\]]*\]/, "");
  for (const [pattern, toEvent] of patterns) {
    const match = pattern.exec(message);
    if (match) return toEvent(match);
  }
  return null;
}

export type RecordingState = {
  /** Game Steam is recording (or would record), else `null`. */
  gameId: string | null;
  /** Steam is recording the game in the background, to cut clips from later. */
  background: boolean;
  /** The player is recording by hand; since when. */
  manualSince: Date | null;
  /** A clip being written right now. */
  savingClip: string | null;
  /** The game Steam was told not to record. */
  disabledGameId: string | null;
};

export const IDLE_RECORDING: RecordingState = {
  gameId: null,
  background: false,
  manualSince: null,
  savingClip: null,
  disabledGameId: null,
};

/**
 * The state after an event. `at` is when it happened (for a recording made by hand).
 */
export function applyRecordingEvent(state: RecordingState, event: RecordingEvent, at = new Date()): RecordingState {
  switch (event.type) {
    case "session":
      return event.gameId === null
        ? { ...IDLE_RECORDING, disabledGameId: null }
        : { ...state, gameId: event.gameId, disabledGameId: null };
    case "recording": {
      const background = event.name.startsWith("bg_");
      if (background) return { ...state, background: event.started };
      return { ...state, manualSince: event.started ? at : null };
    }
    case "clipSaving":
      return { ...state, savingClip: event.clip };
    case "clipSaved":
      return { ...state, savingClip: null };
    case "disabled":
      return { ...IDLE_RECORDING, gameId: event.gameId, disabledGameId: event.gameId };
  }
}

const timePattern = /^\[(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\]/;

/**
 * When a line was logged (local time), if it says.
 */
function loggedAt(line: string): Date | undefined {
  const match = timePattern.exec(line);
  if (!match) return undefined;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  return new Date(year, month - 1, day, hour, minute, second);
}

/**
 * The recording state at the end of a log.
 */
export function parseRecordingState(log: string): RecordingState {
  let state = IDLE_RECORDING;
  for (const line of log.split(/\r?\n/)) {
    const event = parseRecordingLogLine(line);
    if (event) state = applyRecordingEvent(state, event, loggedAt(line));
  }
  return state;
}

// Enough for the current session in all but very long ones; Steam logs a lot here.
const TAIL_BYTES = 512 * 1024;

/**
 * Like `parseRecordingState`, from the end of the log file; idle when it cannot be read.
 */
export async function readRecordingState(file: string): Promise<RecordingState> {
  try {
    const handle = await fs.open(file, "r");
    try {
      const { size } = await handle.stat();
      const from = Math.max(0, size - TAIL_BYTES);
      const buffer = Buffer.alloc(size - from);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, from);
      return parseRecordingState(buffer.toString("utf8", 0, bytesRead));
    } finally {
      await handle.close();
    }
  } catch {
    return IDLE_RECORDING;
  }
}
