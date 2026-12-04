import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SteamUsers } from "../../src/services/steam";

describe("SteamUsers.refreshAvatars", () => {
  const steamId64 = "76561190000000001";
  let steamPath: string;
  let avatarPath: string;

  const dataUri = (bytes: number[]): string => `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`;

  /** Write the cached avatar the way Steam does when the account changes it. */
  async function writeAvatar(bytes: number[], modified: Date): Promise<void> {
    await fs.writeFile(avatarPath, Buffer.from(bytes));
    await fs.utimes(avatarPath, modified, modified);
  }

  beforeEach(async () => {
    steamPath = await fs.mkdtemp(path.join(os.tmpdir(), "superior-steam-users-"));
    avatarPath = path.join(steamPath, "config", "avatarcache", `${steamId64}.png`);
    await fs.mkdir(path.dirname(avatarPath), { recursive: true });
    await fs.writeFile(
      path.join(steamPath, "config", "loginusers.vdf"),
      `"users"\n{\n\t"${steamId64}"\n\t{\n\t\t"AccountName"\t\t"someone"\n\t\t"PersonaName"\t\t"Someone"\n\t}\n}\n`,
    );
    await writeAvatar([1, 2, 3], new Date("2026-12-01T10:00:00Z"));
  });

  afterEach(async () => {
    await fs.rm(steamPath, { recursive: true, force: true });
  });

  it("reports nothing while the avatar stays the same", async () => {
    const users = await SteamUsers.create(steamPath);

    expect(await users.refreshAvatars()).toBe(false);
    expect(await users.refreshAvatars()).toBe(false);
    expect(users.loggedInUsers[0].avatarBase64).toBe(dataUri([1, 2, 3]));
  });

  it("picks up an avatar Steam has rewritten", async () => {
    const users = await SteamUsers.create(steamPath);
    await users.refreshAvatars();

    await writeAvatar([9, 9, 9, 9], new Date("2026-12-04T19:58:00Z"));

    expect(await users.refreshAvatars()).toBe(true);
    expect(users.loggedInUsers[0].avatarBase64).toBe(dataUri([9, 9, 9, 9]));
    expect(await users.refreshAvatars()).toBe(false);
  });

  it("picks up an avatar that was cached after the account was read", async () => {
    await fs.rm(avatarPath);
    const users = await SteamUsers.create(steamPath);
    expect(users.loggedInUsers[0].avatarBase64).toBe("");

    await writeAvatar([4, 5, 6], new Date("2026-12-04T20:00:00Z"));

    expect(await users.refreshAvatars()).toBe(true);
    expect(users.loggedInUsers[0].avatarBase64).toBe(dataUri([4, 5, 6]));
  });
});
