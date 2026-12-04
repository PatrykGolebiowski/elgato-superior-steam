import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compositeAppIcon } from "../../src/services/image-compositor";
import {
  parseContentLogLine,
  parseDepotChunksLine,
  parseDepotState,
  readContentLog,
  readDownloadProgress,
  updateStateFromFlags,
} from "../../src/services/steam-content";
import { LogFollower } from "../../src/services/steam-log";

const at = "[2026-12-02 11:20:53] AppID 5032750 state changed : ";

describe("parseContentLogLine", () => {
  it("reports an app that needs an update", () => {
    expect(parseContentLogLine(`${at}Update Required,Fully Installed,`)).toEqual({
      appId: "5032750",
      state: "pending",
    });
    expect(parseContentLogLine(`${at}Update Required,Fully Installed,Update Queued,`)?.state).toBe("pending");
    expect(parseContentLogLine(`${at}Update Required,Fully Installed, (Update delayed for 30 secs)`)?.state).toBe(
      "pending",
    );
  });

  it("reports an app being updated", () => {
    expect(
      parseContentLogLine(`${at}Update Required,Fully Installed,Update Queued,Update Running,Update Started,`)?.state,
    ).toBe("updating");
    // while the downloaded files are put in place
    expect(parseContentLogLine(`${at}Fully Installed,Update Queued,Update Running,`)?.state).toBe("updating");
  });

  it("reports a paused update", () => {
    expect(
      parseContentLogLine(`${at}Update Required,Fully Installed,Update Queued,Update Started, (Suspended)`)?.state,
    ).toBe("paused");
    expect(parseContentLogLine(`${at}Update Required,Fully Installed,Update Paused,`)?.state).toBe("paused");
  });

  it("reports an app that is up to date", () => {
    expect(parseContentLogLine(`${at}Fully Installed,`)?.state).toBe("none");
    expect(parseContentLogLine(`${at}Fully Installed,App Running,`)?.state).toBe("none");
    // logged in passing when an update finishes
    expect(parseContentLogLine(`${at}Fully Installed,Update Queued,`)?.state).toBe("none");
  });

  it("ignores everything else", () => {
    expect(parseContentLogLine("[2026-12-02 14:54:08] Current download rate: 0.000 Mbps")).toBeNull();
    expect(
      parseContentLogLine("[2026-12-02 11:21:01] AppID 5032750 App update changed : Running Update,Downloading,"),
    ).toBeNull();
    expect(parseContentLogLine("")).toBeNull();
  });
});

describe("updateStateFromFlags", () => {
  it("reads the update state from manifest flags", () => {
    expect(updateStateFromFlags(4)).toBe("none");
    expect(updateStateFromFlags(4 | 2)).toBe("pending");
    expect(updateStateFromFlags(2 | 1024)).toBe("pending");
    expect(updateStateFromFlags(4 | 2 | 256 | 1024)).toBe("updating");
    expect(updateStateFromFlags(4 | 2 | 512)).toBe("paused");
  });
});

describe("parseDepotChunksLine", () => {
  it("reads how many chunks a depot has", () => {
    expect(
      parseDepotChunksLine("[2026-12-04 19:39:54] Downloading 65521 chunks for depot 1091501 (3524634124112875626)"),
    ).toEqual({ depotId: "1091501", chunks: 65521 });
  });

  it("ignores everything else", () => {
    expect(parseDepotChunksLine("[2026-12-04 19:41:06] Current download rate: 898.845 Mbps")).toBeNull();
  });
});

/** A depot state file as Steam writes it: header, then one record per finished chunk. */
function depotState(bytes: number, chunksDone: number): Buffer {
  const file = Buffer.alloc(24 + chunksDone * 24);
  file.write("MO42", 0, "latin1");
  file.writeBigUInt64LE(BigInt(bytes), 16);
  return file;
}

describe("parseDepotState", () => {
  it("reads the depot size and the finished chunks", () => {
    const file = depotState(66818683782, 27735);

    expect(parseDepotState(file.subarray(0, 24), file.length)).toEqual({ bytes: 66818683782, chunksDone: 27735 });
  });

  it("rejects a file that is not a depot state", () => {
    expect(parseDepotState(Buffer.alloc(24), 24)).toBeNull();
    expect(parseDepotState(Buffer.from("MO42"), 4)).toBeNull();
  });
});

describe("readDownloadProgress", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "superior-steam-downloading-"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("weighs the depots of an app by their size", async () => {
    // 3000 bytes in 30 chunks, 10 done; 1000 bytes in 10 chunks, none done
    await fs.writeFile(path.join(dir, "state_10_11.patch"), depotState(3000, 10));
    await fs.writeFile(path.join(dir, "state_10_12.patch"), depotState(1000, 0));
    await fs.writeFile(path.join(dir, "state_20_21.patch"), depotState(5000, 50)); // another app

    const chunks = new Map([
      ["11", 30],
      ["12", 10],
    ]);

    expect(await readDownloadProgress(dir, "10", chunks)).toBeCloseTo(0.25);
  });

  it("estimates a depot whose chunk count is unknown", async () => {
    // 10 MiB is 10 chunks of at most 1 MiB
    await fs.writeFile(path.join(dir, "state_10_11.patch"), depotState(10 * 1024 * 1024, 5));

    expect(await readDownloadProgress(dir, "10", new Map())).toBeCloseTo(0.5);
  });

  it("gives nothing for an app that is not being downloaded", async () => {
    expect(await readDownloadProgress(dir, "10", new Map())).toBeNull();
    expect(await readDownloadProgress(path.join(dir, "missing"), "10", new Map())).toBeNull();
  });
});

describe("content log on disk", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "superior-steam-content-"));
    file = path.join(dir, "content_log.txt");
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("reads the last state of each app", async () => {
    await fs.writeFile(
      file,
      [
        "[x] AppID 10 state changed : Update Required,Fully Installed,",
        "[x] AppID 20 state changed : Update Required,Fully Installed,Update Queued,Update Running,",
        "[x] Downloading 500 chunks for depot 21 (123)",
        "[x] AppID 10 state changed : Fully Installed,",
        "",
      ].join("\r\n"),
    );

    const { states, depotChunks } = await readContentLog(file);

    expect([...states]).toEqual([
      ["10", "none"],
      ["20", "updating"],
    ]);
    expect([...depotChunks]).toEqual([["21", 500]]);
  });

  it("gives nothing without a log", async () => {
    const { states, depotChunks } = await readContentLog(file);

    expect(states.size).toBe(0);
    expect(depotChunks.size).toBe(0);
  });

  it("follows lines as they are written", async () => {
    const batches: string[][] = [];
    const follower = new LogFollower(file, (lines) => batches.push(lines));

    await fs.writeFile(file, "old\r\n");
    await follower.poll();
    await fs.appendFile(file, "one\r\ntwo\r\nthr");
    await follower.poll();
    await fs.appendFile(file, "ee\r\n");
    await follower.poll();

    expect(batches).toEqual([["one", "two"], ["three"]]);
  });
});

describe("compositeAppIcon", () => {
  const icon = "data:image/png;base64,AAAA";
  const svg = (dataUri: string): string =>
    Buffer.from(dataUri.slice(dataUri.indexOf(",") + 1), "base64").toString("utf8");

  it("draws no badge for an app that is up to date", () => {
    expect(svg(compositeAppIcon(icon, { grayscale: true }))).not.toContain("<circle");
  });

  it("draws a badge for an app that needs an update", () => {
    const image = svg(compositeAppIcon(icon, { updateState: "pending", progress: 0.5 }));

    expect(image).toContain("<circle");
    expect(image).not.toContain("clipPath"); // nothing is filling up yet
  });

  it("fills the icon of an app being downloaded up to its progress", () => {
    const image = svg(compositeAppIcon(icon, { updateState: "updating", progress: 0.5 }));

    expect(image).toContain("clipPath");
    expect(image).toContain(">50%<");
    expect(image).toContain("M0 72.0L"); // the water's surface starts half way up
    expect(image).not.toContain("<circle");
  });

  it("moves the wave of an app being downloaded, not of a paused one", () => {
    const frame = (updateState: "updating" | "paused", wavePhase: number): string =>
      compositeAppIcon(icon, { updateState, progress: 0.5, wavePhase });

    expect(frame("updating", 0.25)).not.toBe(frame("updating", 0.5));
    expect(frame("paused", 0.25)).toBe(frame("paused", 0.5));
    expect(svg(frame("paused", 0))).toContain("<circle"); // the pause badge
  });

  it("shows no percentage while the progress is unknown", () => {
    expect(svg(compositeAppIcon(icon, { updateState: "updating" }))).not.toContain("%<");
  });
});
