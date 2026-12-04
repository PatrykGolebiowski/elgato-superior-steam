import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compositeAppIcon } from "../../src/services/image-compositor";
import {
  parseContentLogLine,
  parseDownloadProgress,
  readUpdateStates,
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

describe("parseDownloadProgress", () => {
  const manifest = (done: string, total: string): string =>
    `"AppState"\n{\n\t"appid"\t\t"250820"\n\t"BytesToDownload"\t\t"${total}"\n\t"BytesDownloaded"\t\t"${done}"\n}\n`;

  it("gives the downloaded share", () => {
    expect(parseDownloadProgress(manifest("250", "1000"))).toBe(0.25);
    expect(parseDownloadProgress(manifest("1000", "1000"))).toBe(1);
  });

  it("gives nothing when there is nothing to download", () => {
    expect(parseDownloadProgress(manifest("0", "0"))).toBeNull();
    expect(parseDownloadProgress('"AppState"\n{\n}\n')).toBeNull();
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
        "[x] AppID 10 state changed : Fully Installed,",
        "",
      ].join("\r\n"),
    );

    expect([...(await readUpdateStates(file))]).toEqual([
      ["10", "none"],
      ["20", "updating"],
    ]);
  });

  it("gives nothing without a log", async () => {
    expect((await readUpdateStates(file)).size).toBe(0);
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
    expect(image).not.toContain('width="60"'); // no progress bar before the download runs
  });

  it("draws the download progress of an app being updated", () => {
    expect(svg(compositeAppIcon(icon, { updateState: "updating", progress: 0.5 }))).toContain('width="60"');
  });
});
