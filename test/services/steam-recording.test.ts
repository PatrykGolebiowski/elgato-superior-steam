import { describe, expect, it } from "vitest";

import {
  applyRecordingEvent,
  IDLE_RECORDING,
  parseRecordingLogLine,
  parseRecordingState,
} from "../../src/services/steam-recording";

// Lines as Steam wrote them on 2026-12-06, a clip saved from the background recording.
const session = "[2026-12-06 16:08:23][23248.697] Starting new game recording session for 632360";
const started =
  "[2026-12-06 16:08:23][23248.771] Game Recording - Recording Started [recording=bg_632360_20261206_150823]";
const saving =
  "[2026-12-06 16:09:26][23311.899] Attempting to save a clip to clip_632360_20261206_150915 from background, timeline_63236020261206_150813[62485] to timeline_63236020261206_150813[70858]: 1 timelines,  including current, BACKGROUND recording";
const saved = "[2026-12-06 16:09:27][23312.416]    ...save successful";
const stopped =
  "[2026-12-06 16:09:58][23343.772] Game Recording - Recording Stopped [recording=bg_632360_20261206_150956]";
const sessionEnd = "[2026-12-06 16:09:58][23343.772] Stopped game recording session";
const gameEnd = "[2026-12-06 16:09:58][23343.772] Game Recording - game stopped [gameid=632360]";
const disabled =
  "[2026-12-05 21:37:38][1.0] Game Recording - would start recording game 3884860, but recording for this game is disabled";

describe("parseRecordingLogLine", () => {
  it("reads sessions, recordings and saved clips", () => {
    expect(parseRecordingLogLine(session)).toEqual({ type: "session", gameId: "632360" });
    expect(parseRecordingLogLine(started)).toEqual({
      type: "recording",
      name: "bg_632360_20261206_150823",
      started: true,
    });
    expect(parseRecordingLogLine(stopped)).toMatchObject({ type: "recording", started: false });
    expect(parseRecordingLogLine(saving)).toEqual({ type: "clipSaving", clip: "clip_632360_20261206_150915" });
    expect(parseRecordingLogLine(saved)).toEqual({ type: "clipSaved" });
    expect(parseRecordingLogLine(sessionEnd)).toEqual({ type: "session", gameId: null });
    expect(parseRecordingLogLine(gameEnd)).toEqual({ type: "session", gameId: null });
    expect(parseRecordingLogLine(disabled)).toEqual({ type: "disabled", gameId: "3884860" });
  });

  it("ignores everything else", () => {
    expect(parseRecordingLogLine("[2026-12-06 16:08:23][1.0] >>> Capture method set to Game polled D3D11")).toBeNull();
    expect(parseRecordingLogLine("")).toBeNull();
  });
});

describe("recording state", () => {
  it("follows a game being recorded in the background and a clip being saved", () => {
    expect(parseRecordingState([session, started].join("\r\n"))).toEqual({
      ...IDLE_RECORDING,
      gameId: "632360",
      background: true,
    });
    expect(parseRecordingState([session, started, saving].join("\n")).savingClip).toBe("clip_632360_20261206_150915");
    expect(parseRecordingState([session, started, saving, saved].join("\n"))).toMatchObject({
      gameId: "632360",
      background: true,
      savingClip: null,
    });
    expect(parseRecordingState([session, started, stopped, sessionEnd, gameEnd].join("\n"))).toEqual(IDLE_RECORDING);
  });

  it("knows when a recording by hand started", () => {
    const manual = started.replace("bg_632360_20261206_150823", "632360_20261206_150900");
    const at = new Date(2026, 11, 6, 16, 9, 0);
    const state = applyRecordingEvent(
      applyRecordingEvent(IDLE_RECORDING, { type: "session", gameId: "632360" }),
      parseRecordingLogLine(manual)!,
      at,
    );
    expect(state).toMatchObject({ background: false, manualSince: at });
    expect(parseRecordingState([session, manual].join("\n")).manualSince).toEqual(new Date(2026, 11, 6, 16, 8, 23));
  });

  it("remembers a game that is not recorded", () => {
    expect(parseRecordingState(disabled)).toEqual({
      ...IDLE_RECORDING,
      gameId: "3884860",
      disabledGameId: "3884860",
    });
  });
});
