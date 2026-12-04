import fs from "fs/promises";
import path from "path";
import streamDeck from "@elgato/streamdeck";
import * as VDF from "@node-steam/vdf";
import jpeg from "jpeg-js";

import { toPngDataUri } from "./png";

const PROFILE_URL = "https://steamcommunity.com/profiles/";
const AVATAR_URL = "https://avatars.fastly.steamstatic.com/";
const REQUEST_TIMEOUT_MS = 5000;

// SteamID of account 0; the account ID, which names its userdata folder, counts from here.
const FIRST_STEAM_ID = 76561197960265728n;

/**
 * The hash of the avatar in a Steam profile's XML, or `null` when it has none of
 * the expected shape. The first `avatarFull` is the profile's own; the ones after
 * it belong to its groups.
 */
export function parseProfileAvatarHash(profileXml: string): string | null {
  const url = /<avatarFull>\s*(?:<!\[CDATA\[)?\s*([^\]<\s]+)/.exec(profileXml)?.[1];
  return /\/([0-9a-f]{40})_full\.jpg$/.exec(url ?? "")?.[1] ?? null;
}

/**
 * The hash of an account's own avatar in its `localconfig.vdf`, or `null` when there is none.
 */
export function parseClientAvatarHash(localConfig: string, accountId: string): string | null {
  const config = VDF.parse(localConfig) as any;
  const hash = config?.UserLocalConfigStore?.friends?.[accountId]?.avatar;
  // All zeros stands for an account without an avatar.
  return typeof hash === "string" && /^(?!0+$)[0-9a-f]{40}$/.test(hash) ? hash : null;
}

/**
 * Turn the JPEG Steam serves for an avatar into the PNG data URI the keys work with.
 */
export function avatarJpegToPng(jpegBytes: Uint8Array): string {
  const { width, height, data } = jpeg.decode(jpegBytes, { useTArray: true, formatAsRGBA: true });
  return toPngDataUri(data, width, height);
}

async function get(url: string): Promise<Response> {
  const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`${new URL(url).host} answered ${response.status}`);
  }
  return response;
}

/**
 * Keeps track of the avatar each account has right now.
 *
 * Two sources name it: Steam's client notes the avatar of the account signed in
 * on this PC the moment it changes, and the public profile also knows about
 * changes made elsewhere. Either can lag behind the other, so neither is always
 * right: what counts is the last *change* reported. A source repeating what it
 * said before is never news, and so cannot bring an old avatar back.
 */
export class AvatarTracker {
  /** The avatar each source named last, by source and account. */
  private reported = new Map<string, string>();
  /** The avatar each account has, going by the last change. */
  private latest = new Map<string, string>();
  /** Accounts whose avatar was seen to change. */
  private changed = new Set<string>();
  /** The avatar downloaded for each account. */
  private images = new Map<string, { hash: string; image: string }>();
  /** When each account's `localconfig.vdf` was last modified, as of the last read. */
  private configModified = new Map<string, number>();

  /**
   * The account's avatar as a PNG data URI, once known.
   */
  image(steamId64: string): string | undefined {
    return this.images.get(steamId64)?.image;
  }

  /**
   * The account last used on this PC, of those checked: the one whose config
   * Steam's client wrote most recently.
   */
  lastUsedAccount(): string | undefined {
    let last: [string, number] | undefined;
    for (const entry of this.configModified) {
      if (!last || entry[1] > last[1]) last = entry;
    }
    return last?.[0];
  }

  /**
   * Look at what Steam's client noted on this PC; next to free unless it wrote
   * something. Returns whether the account's avatar changed.
   */
  async checkClient(steamPath: string, steamId64: string): Promise<boolean> {
    let hash: string | null;
    try {
      const accountId = String(BigInt(steamId64) - FIRST_STEAM_ID);
      const file = path.join(steamPath, "userdata", accountId, "config", "localconfig.vdf");

      const { mtimeMs } = await fs.stat(file);
      if (this.configModified.get(steamId64) === mtimeMs) return false;

      hash = parseClientAvatarHash(await fs.readFile(file, "utf8"), accountId);
      this.configModified.set(steamId64, mtimeMs);
    } catch {
      return false; // never signed in here, or being written: looked at again next time
    }

    return this.report("client", steamId64, hash) ? this.load(steamId64) : false;
  }

  /**
   * Ask the account's public profile. Returns whether the account's avatar changed.
   */
  async checkProfile(steamId64: string): Promise<boolean> {
    try {
      // Steam lets the page be cached for an hour; a new address gets a fresh one.
      const response = await get(`${PROFILE_URL}${encodeURIComponent(steamId64)}?xml=1&t=${Date.now()}`);
      this.report("profile", steamId64, parseProfileAvatarHash(await response.text()));
    } catch (error) {
      streamDeck.logger.warn(`[AvatarTracker] Failed to read the profile: ${error}`);
    }

    // Even without news: a download may have failed before.
    return this.load(steamId64);
  }

  private report(source: string, steamId64: string, hash: string | null): boolean {
    const key = `${source}:${steamId64}`;
    const before = this.reported.get(key);
    if (!hash || before === hash) return false;

    this.reported.set(key, hash);
    if (before) {
      this.changed.add(steamId64);
    } else if (this.changed.has(steamId64)) {
      return false; // a first answer is no change, and may be from before the one that was seen
    }
    this.latest.set(steamId64, hash);
    return true;
  }

  private async load(steamId64: string): Promise<boolean> {
    const hash = this.latest.get(steamId64);
    if (!hash || this.images.get(steamId64)?.hash === hash) return false;

    try {
      const response = await get(`${AVATAR_URL}${hash}_full.jpg`);
      const image = avatarJpegToPng(new Uint8Array(await response.arrayBuffer()));

      // Changed again, or loaded by another check, in the meantime.
      if (this.latest.get(steamId64) !== hash || this.images.get(steamId64)?.hash === hash) return false;

      this.images.set(steamId64, { hash, image });
      return true;
    } catch (error) {
      streamDeck.logger.warn(`[AvatarTracker] Failed to download the avatar: ${error}`);
      return false;
    }
  }
}
