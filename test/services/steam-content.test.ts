import fs from "fs/promises";
import os from "os";
import path from "path";
import UPNG from "upng-js";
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

  it("reports an app being uninstalled and one uninstalled", () => {
    expect(parseContentLogLine(`${at}Update Required,Fully Installed,Files Missing,Uninstalling,`)?.state).toBe(
      "uninstalled",
    );
    expect(parseContentLogLine(`${at}Uninstalled,`)?.state).toBe("uninstalled");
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

  it("keeps a depot's chunk count when a paused download goes on", async () => {
    const start = "[x] AppID 20 update started : download 0/900, store 0/0";
    const resume = "[x] AppID 20 update started : download 100/900, store 0/0";
    const chunks = (count: number) => `[x] Downloading ${count} chunks for depot 21 (123)`;

    await fs.writeFile(file, [start, chunks(500), resume, chunks(430), ""].join("\r\n"));
    expect((await readContentLog(file)).depotChunks.get("21")).toBe(500);

    // A new download (an update, a repair) counts from the start.
    await fs.appendFile(file, [start, chunks(30), ""].join("\r\n"));
    expect((await readContentLog(file)).depotChunks.get("21")).toBe(30);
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
  // A plain red, opaque icon
  const red = new Uint8Array(16 * 16 * 4);
  for (let i = 0; i < red.length; i += 4) red.set([255, 0, 0, 255], i);
  const icon = `data:image/png;base64,${Buffer.from(UPNG.encode([red.buffer], 16, 16, 0)).toString("base64")}`;

  const svg = (dataUri: string): string =>
    Buffer.from(dataUri.slice(dataUri.indexOf(",") + 1), "base64").toString("utf8");

  /** The pixel at (x, y) of the image embedded in a composited icon. */
  function pixel(dataUri: string, x: number, y: number): number[] {
    const href = /href="data:image\/png;base64,([^"]+)"/.exec(svg(dataUri))?.[1] ?? "";
    const png = Buffer.from(href, "base64");
    const image = UPNG.decode(png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) as ArrayBuffer);
    const rgba = new Uint8Array(UPNG.toRGBA8(image)[0]);
    return [...rgba.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4)];
  }

  it("draws no badge for an app that is up to date", () => {
    expect(svg(compositeAppIcon(icon, { grayscale: true }))).not.toContain("<circle");
  });

  it("crosses out an app that is not installed, in gray and dark", () => {
    const image = svg(compositeAppIcon(icon, { updateState: "uninstalled" }));

    expect(image).toContain('filter="url(#grayscale)"');
    expect(image).toContain('fill-opacity="0.55"');
    expect(image).toContain("<circle");
    expect(image).toContain("M109.5 21.5"); // the cross
  });

  it("crosses out an app that is not installed even without an icon", () => {
    const image = svg(compositeAppIcon(null, { updateState: "uninstalled" }));

    expect(image).not.toContain("<image");
    expect(image).toContain("<rect");
    expect(image).toContain("<circle");
  });

  it("draws a badge for an app that needs an update", () => {
    const image = compositeAppIcon(icon, { updateState: "pending", progress: 0.5 });

    expect(svg(image)).toContain("<circle");
    expect(svg(image)).not.toContain("%<");
    expect(pixel(image, 8, 2)).toEqual([255, 0, 0, 255]); // the icon itself is untouched
  });

  it("fills the icon of an app being downloaded up to its progress", () => {
    const image = compositeAppIcon(icon, { updateState: "updating", progress: 0.5 });

    expect(svg(image)).toContain(">50%<");
    expect(svg(image)).not.toContain("<circle");

    // gray and dimmed above the water, in colour below it
    const [r, g, b, a] = pixel(image, 72, 20);
    expect(r).toBe(g);
    expect(g).toBe(b);
    expect(r).toBeLessThan(100);
    expect(a).toBe(255);
    expect(pixel(image, 72, 130)).toEqual([255, 0, 0, 255]);
  });

  it("is gray all over at the start and in colour all over at the end", () => {
    const start = pixel(compositeAppIcon(icon, { updateState: "updating", progress: 0 }), 72, 100);
    expect(start[0]).toBe(start[1]);

    const end = compositeAppIcon(icon, { updateState: "updating", progress: 1 });
    expect(pixel(end, 72, 0)).toEqual([255, 0, 0, 255]);
    expect(svg(end)).toContain(">100%<");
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

  it("keeps an icon it cannot decode, with the percentage on it", () => {
    const jpeg = "data:image/jpeg;base64,AAAA";
    const image = svg(compositeAppIcon(jpeg, { updateState: "updating", progress: 0.3 }));

    expect(image).toContain(`href="${jpeg}"`);
    expect(image).toContain(">30%<");
  });
});
