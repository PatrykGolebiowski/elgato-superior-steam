import { mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import decodeIco from "decode-ico";
import { afterAll, expect, it } from "vitest";

import { readExeIcon } from "../../src/services/exe-icon";

const dir = mkdtempSync(path.join(os.tmpdir(), "superior-steam-exe-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// The plugin and its tests only run on Windows, which brings programs with icons.
it("reads the icon of a program", async () => {
  const icon = await readExeIcon(path.join(process.env.SystemRoot ?? "C:\\Windows", "explorer.exe"));
  expect(icon).not.toBeNull();

  const images = decodeIco(new Uint8Array(icon!));
  expect(images.length).toBeGreaterThan(0);
  expect(Math.max(...images.map((image) => image.width))).toBeGreaterThanOrEqual(32);
});

it("is null for a file that is no program or does not exist", async () => {
  const text = path.join(dir, "not-a-program.exe");
  writeFileSync(text, "hello");

  expect(await readExeIcon(text)).toBeNull();
  expect(await readExeIcon(path.join(dir, "missing.exe"))).toBeNull();
});
