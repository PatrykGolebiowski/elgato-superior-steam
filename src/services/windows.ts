import { execFile } from "child_process";
import { randomUUID } from "crypto";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

// Absolute paths so a stray reg.exe/tasklist.exe on PATH is never picked up.
const system32 = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const regExe = path.join(system32, "reg.exe");
const tasklistExe = path.join(system32, "tasklist.exe");
const taskkillExe = path.join(system32, "taskkill.exe");

const REG_EXPORT_ATTEMPTS = 3;

export type RegistryValues = Record<string, string | number>;

/**
 * Parse the values of the first key in a `.reg` export.
 * Only string (REG_SZ) and number (REG_DWORD) values are returned.
 */
export function parseRegExport(content: string): RegistryValues {
  const values: RegistryValues = {};
  let inFirstKey = false;

  for (const rawLine of content.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.trim();

    if (line.startsWith("[")) {
      if (inFirstKey) break; // subkeys follow - not needed
      inFirstKey = true;
      continue;
    }
    if (!inFirstKey) continue;

    const match = /^"((?:[^"\\]|\\.)*)"=(.*)$/.exec(line);
    if (!match) continue;

    const name = unescapeRegString(match[1]);
    const data = match[2];

    const text = /^"((?:[^"\\]|\\.)*)"$/.exec(data);
    if (text) {
      values[name] = unescapeRegString(text[1]);
      continue;
    }

    const dword = /^dword:([0-9a-f]{1,8})$/i.exec(data);
    if (dword) {
      values[name] = parseInt(dword[1], 16);
    }
  }

  return values;
}

function unescapeRegString(value: string): string {
  return value.replace(/\\(.)/g, "$1");
}

/**
 * Read the values of a registry key, e.g. `HKCU\Software\Valve\Steam`.
 * Resolves to `null` when the key does not exist or cannot be read.
 *
 * Uses `reg.exe export` rather than `reg.exe query`: the export is always
 * UTF-16, so values with non-ASCII characters survive regardless of codepage.
 */
export async function readRegistryKey(key: string): Promise<RegistryValues | null> {
  // `reg.exe export` occasionally fails with "Unable to write to the file" when
  // several exports run at the same moment, so a failure is retried.
  for (let attempt = 1; attempt <= REG_EXPORT_ATTEMPTS; attempt++) {
    const file = path.join(os.tmpdir(), `superior-steam-${randomUUID()}.reg`);

    try {
      await execFileAsync(regExe, ["export", key, file, "/y"], { windowsHide: true });
      return parseRegExport(await fs.readFile(file, "utf16le"));
    } catch {
      if (attempt < REG_EXPORT_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 40 * attempt));
      }
    } finally {
      await fs.rm(file, { force: true }).catch(() => undefined);
    }
  }

  return null;
}

/**
 * Whether a process with the given image name (e.g. `steam.exe`) is running.
 */
export async function isProcessRunning(imageName: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(tasklistExe, ["/FI", `IMAGENAME eq ${imageName}`, "/NH", "/FO", "CSV"], {
      windowsHide: true,
    });
    // A match is a CSV row starting with the image name; "no tasks" is a localized message.
    return stdout.toLowerCase().includes(`"${imageName.toLowerCase()}"`);
  } catch {
    return false;
  }
}

/**
 * Ask a process to close, as if its window's close button was clicked; it may
 * still ask about unsaved work or refuse. Resolves to `false` when the process has
 * no window to close (or may not be touched).
 */
export async function closeProcess(pid: number): Promise<boolean> {
  try {
    // Without /F, taskkill only sends the close request and never ends the process itself.
    await execFileAsync(taskkillExe, ["/PID", String(pid)], { windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Ask every process of a program (e.g. `RocketLeague.exe`) to close, the way
 * `closeProcess` does. Resolves to `false` when none could be asked.
 */
export async function closeProcessesByImage(imageName: string): Promise<boolean> {
  // A name only, never a pattern: taskkill would take "*" as one.
  if (!/^[^\\/:*?"<>|]+\.exe$/i.test(imageName)) return false;

  try {
    await execFileAsync(taskkillExe, ["/IM", imageName], { windowsHide: true });
    return true;
  } catch {
    return false;
  }
}
