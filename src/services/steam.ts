import fs from "fs/promises";
import path from "path";
import open, { openApp } from "open";
import streamDeck from "@elgato/streamdeck";
import * as VDF from "@node-steam/vdf";
import decodeIco from "decode-ico";
import UPNG from "upng-js";

import { AppUpdateState, readContentLog, readDownloadProgress, updateStateFromFlags } from "./steam-content";
import { readBigPictureState } from "./steam-log";
import { readExeIcon } from "./exe-icon";
import { readRunningApps, readTrackedPids } from "./steam-play";
import { isShortcutId, readShortcuts, SteamShortcut } from "./steam-shortcuts";
import { closeProcess, closeProcessesByImage, isProcessRunning, readRegistryKey } from "./windows";
import { Hotkey, parseSteamHotkey } from "./keyboard";

/** Game recording hotkeys; `null` for none. */
export type RecordingHotkeys = { toggle: Hotkey | null; marker: Hotkey | null; instantClip: Hotkey | null };

// Steam's defaults (from steamui.dll): Ctrl+F11 starts/stops a recording or a clip,
// Ctrl+F12 adds a timeline marker, an instant clip has no key.
const DEFAULT_RECORDING_HOTKEYS: RecordingHotkeys = {
  toggle: { keys: [0x11, 0x7a] },
  marker: { keys: [0x11, 0x7b] },
  instantClip: null,
};

import { SteamCMD } from "./steam-cmd";

const STEAM_REGISTRY_KEY = "HKCU\\Software\\Valve\\Steam";

// How long a launch waits for Steam to sign in as another account (the user may have
// to confirm it on their phone), and how often it looks.
const SIGN_IN_TIMEOUT_MS = 180000;
const SIGN_IN_CHECK_MS = 1000;

// Counts what was asked of Steam, so that a launch still waiting for an account to sign
// in gives way to anything asked later. Outlives a `Steam`, which is read anew when Steam starts.
let latestRequest = 0;

/**
 * Split a command line into arguments; double quotes keep an argument with spaces together.
 */
export function splitArguments(commandLine: string): string[] {
  const args = commandLine.match(/(?:"[^"]*"|[^\s"])+/g) ?? [];
  return args.map((arg) => arg.replaceAll('"', ""));
}

/**
 * Make an argument survive `openApp`, which puts it in quotes inside a PowerShell
 * string: there `$` and a backtick have a meaning, and a backslash at the end would
 * escape the closing quote.
 */
export function escapeArgument(arg: string): string {
  return arg.replace(/\\+$/, "$&$&").replace(/[`$]/g, "`$&");
}

/**
 * The largest picture of an .ico file, as a PNG data URI; `null` when it has none.
 */
function icoToPngDataUri(ico: Buffer): string | null {
  const images = decodeIco(new Uint8Array(ico));
  if (images.length === 0) return null;

  const largest = images.reduce((max, img) => (img.width > max.width ? img : max));
  streamDeck.logger.debug(`[SteamLibrary] Using ${largest.width}x${largest.height} ${largest.type.toUpperCase()} icon`);

  // A PNG picture is stored as it is; any other is raw RGBA pixels.
  const png =
    largest.type === "png"
      ? largest.data
      : new Uint8Array(UPNG.encode([new Uint8Array(largest.data).buffer], largest.width, largest.height, 0));
  return `data:image/png;base64,${Buffer.from(png).toString("base64")}`;
}

class SteamUserRegistry {
  private static readonly debugPrefix = "[SteamUserRegistry]";

  // Init
  private constructor(
    private _steamExe: string,
    private _steamPath: string,
    private _autoLoginUser: string,
  ) {}

  static async create(): Promise<SteamUserRegistry> {
    streamDeck.logger.debug(`${SteamUserRegistry.debugPrefix} Creating instance...`);

    const registry = await readRegistryKey(STEAM_REGISTRY_KEY);
    const steamExe = registry?.SteamExe;
    const steamPath = registry?.SteamPath;

    if (typeof steamExe !== "string" || typeof steamPath !== "string" || !steamExe || !steamPath) {
      throw new Error("Steam installation not found in the registry");
    }

    const autoLoginUser = registry?.AutoLoginUser;

    return new SteamUserRegistry(
      path.normalize(steamExe),
      path.normalize(steamPath),
      typeof autoLoginUser === "string" ? autoLoginUser : "",
    );
  }

  // Getters
  get steamExe(): string {
    return this._steamExe;
  }

  get steamPath(): string {
    return this._steamPath;
  }

  get autoLoginUser(): string {
    return this._autoLoginUser;
  }
}

class SteamLibrary {
  private static readonly debugPrefix = "[SteamLibrary]";

  // Apps to exclude from installed apps list
  private static readonly appExceptions = new Set<number>([
    228980, // Steamworks Common Redistributables
  ]);

  // Icons to skip (no proper icon available)
  private static readonly iconExceptions = new Set([
    "SteamMovie", // Not a game icon
  ]);

  // How long non-Steam games read from Steam's files count as current.
  private static readonly shortcutsFreshMs = 2000;

  // appId -> PNG data URI of the high-resolution client icon
  private static readonly iconCache = new Map<string, string>();

  private _folders: SteamLibraryFolders[] = [];
  private _installedApps: SteamApp[] = [];
  private _shortcuts: SteamShortcut[] = [];
  private _shortcutsReadAt = Date.now();
  private _shortcutsReading: Promise<void> = Promise.resolve();
  private _steamPath: string = "";
  private _steam_cmd: SteamCMD;

  // Init
  private constructor(api: SteamCMD) {
    this._steam_cmd = api;
  }

  static async create(steamPath: string, api: SteamCMD): Promise<SteamLibrary> {
    streamDeck.logger.debug(`${SteamLibrary.debugPrefix} Creating instance...`);

    const library = new SteamLibrary(api);
    await library.initialize(steamPath);

    return library;
  }

  private async initialize(steamPath: string): Promise<void> {
    this._steamPath = steamPath;
    this._folders = await this.parseLibraryVDF(steamPath);
    this._installedApps = await this.parseGameVDF(this._folders);
    this._shortcuts = await readShortcuts(steamPath);
    streamDeck.logger.debug(`${SteamLibrary.debugPrefix} Found ${this._shortcuts.length} non-Steam games`);
  }

  /**
   * Read the non-Steam games again, unless that was done a moment ago (several
   * keys ask at once).
   */
  reloadShortcuts(): Promise<void> {
    if (Date.now() - this._shortcutsReadAt < SteamLibrary.shortcutsFreshMs) return this._shortcutsReading;

    this._shortcutsReadAt = Date.now();
    this._shortcutsReading = readShortcuts(this._steamPath)
      .then((shortcuts) => void (this._shortcuts = shortcuts))
      .catch(
        (error) => void streamDeck.logger.warn(`${SteamLibrary.debugPrefix} Cannot read non-Steam games: ${error}`),
      );
    return this._shortcutsReading;
  }

  // Getters
  get libraryFolders(): SteamLibraryFolders[] {
    return this._folders;
  }

  get installedApps(): SteamApp[] {
    return this._installedApps.filter((app) => !SteamLibrary.appExceptions.has(app.id));
  }

  /** Non-Steam games added to Steam, on any account. */
  get shortcuts(): SteamShortcut[] {
    return this._shortcuts;
  }

  async getAppIconBase64(appId: string): Promise<string | null> {
    // App ids end up in file paths below
    if (!/^\d+$/.test(appId)) {
      return null;
    }

    // Decoding an .ico and encoding a PNG is the expensive part - do it once per app.
    const cached = SteamLibrary.iconCache.get(appId);
    if (cached) {
      return cached;
    }

    if (isShortcutId(appId)) {
      const shortcut = this._shortcuts.find((s) => s.gameId === appId);
      const icon = shortcut && (await this.readShortcutIcon(shortcut));
      if (icon) SteamLibrary.iconCache.set(appId, icon);
      return icon || null;
    }

    const clientIconHash = await this._steam_cmd.getClientIcon(appId);
    if (clientIconHash) {
      const icon = await this.readClientIcon(appId, clientIconHash);
      if (icon) {
        SteamLibrary.iconCache.set(appId, icon);
        return icon;
      }
    }

    // Offline or unknown app: fall back to the small icon Steam caches locally.
    return this.readLibraryCacheIcon(appId);
  }

  /**
   * Read the small (32x32) app icon from Steam's library cache.
   */
  private async readLibraryCacheIcon(appId: string): Promise<string | null> {
    const cacheDir = path.join(this._steamPath, "appcache", "librarycache", appId);

    try {
      const files = await fs.readdir(cacheDir);
      const iconFile = files.find((file) => /^[0-9a-f]{40}\.jpg$/i.test(file));
      if (!iconFile) {
        return null;
      }

      const base64 = await fs.readFile(path.join(cacheDir, iconFile), "base64");
      return `data:image/jpeg;base64,${base64}`;
    } catch {
      streamDeck.logger.debug(`${SteamLibrary.debugPrefix} No library cache icon for app ${appId}`);
      return null;
    }
  }

  /**
   * Read the high-resolution client icon (.ico) and convert it to a PNG data URI.
   */
  private async readClientIcon(appId: string, clientIconHash: string): Promise<string | null> {
    try {
      // Skip known problematic icons
      if (SteamLibrary.iconExceptions.has(clientIconHash)) {
        streamDeck.logger.debug(`${SteamLibrary.debugPrefix} Skipping icon ${clientIconHash} (in exception list)`);
        return null;
      }

      // Read .ico from local Steam folder
      const icoPath = path.join(this._steamPath, "steam", "games", `${clientIconHash}.ico`);

      streamDeck.logger.debug(`${SteamLibrary.debugPrefix} Reading icon from: ${icoPath}`);

      const icon = icoToPngDataUri(await fs.readFile(icoPath));
      if (!icon) streamDeck.logger.warn(`${SteamLibrary.debugPrefix} No icons found for app ${appId}`);
      return icon;
    } catch (error) {
      streamDeck.logger.warn(`${SteamLibrary.debugPrefix} Error getting app icon: ${error}`);
      return null;
    }
  }

  /**
   * The icon of a non-Steam game: the picture chosen for it in Steam, else the icon
   * of its program.
   */
  private async readShortcutIcon(shortcut: SteamShortcut): Promise<string | null> {
    for (const file of [shortcut.icon, shortcut.exe]) {
      if (!file) continue;

      try {
        const extension = path.extname(file).toLowerCase();
        if (extension === ".png" || extension === ".jpg" || extension === ".jpeg") {
          const type = extension === ".png" ? "png" : "jpeg";
          return `data:image/${type};base64,${await fs.readFile(file, "base64")}`;
        }

        const ico = extension === ".ico" ? await fs.readFile(file) : await readExeIcon(file);
        const icon = ico && icoToPngDataUri(ico);
        if (icon) return icon;
      } catch (error) {
        streamDeck.logger.debug(`${SteamLibrary.debugPrefix} No icon in ${file}: ${error}`);
      }
    }
    return null;
  }

  private async parseLibraryVDF(steamPath: string): Promise<SteamLibraryFolders[]> {
    const libraryFolders: SteamLibraryFolders[] = [];
    const vdfPath = path.join(steamPath, "steamapps", "libraryfolders.vdf");

    streamDeck.logger.trace(`${SteamLibrary.debugPrefix} Library config path: ${vdfPath}`);

    const vdfFileContent = await fs.readFile(vdfPath, "utf-8");
    const parsedContent = VDF.parse(vdfFileContent) as object;

    // Parse VDF structure to extract library folders
    const libraryData = (parsedContent as any).libraryfolders || parsedContent;
    for (const value of Object.values(libraryData)) {
      if (typeof value === "object" && value !== null && "path" in value) {
        const libraryEntry = value as any;
        const folder: SteamLibraryFolders = {
          path: path.join(libraryEntry.path, "steamapps"),
          contentid: String(libraryEntry.contentid || ""),
          totalsize: String(libraryEntry.totalsize || "0"),
          apps: libraryEntry.apps ? Object.keys(libraryEntry.apps) : [],
        };
        libraryFolders.push(folder);
      }
    }
    streamDeck.logger.debug(`${SteamLibrary.debugPrefix} Found ${libraryFolders.length} library folders`);
    return libraryFolders;
  }

  /**
   * Parse game configurations from all library folders
   */
  private async parseGameVDF(folders: SteamLibraryFolders[]): Promise<SteamApp[]> {
    const apps: SteamApp[] = [];

    for (const folder of folders) {
      let manifestFiles: string[];
      try {
        const files = await fs.readdir(folder.path);
        manifestFiles = files.filter((file) => path.extname(file) === ".acf");
      } catch (error) {
        // e.g. a library on a drive that is currently disconnected
        streamDeck.logger.warn(
          `${SteamLibrary.debugPrefix} Skipping unreadable library folder ${folder.path}: ${error}`,
        );
        continue;
      }

      streamDeck.logger.debug(`${SteamLibrary.debugPrefix} Found ${manifestFiles.length} manifests in ${folder.path}`);

      // Parse all manifests in parallel for performance
      const gamePromises = manifestFiles.map(async (manifest) => {
        const manifestPath = path.join(folder.path, manifest);

        let parsedContent: any;
        try {
          const vdfContent = await fs.readFile(manifestPath, "utf-8");
          parsedContent = VDF.parse(String(vdfContent)) as any;
        } catch (error) {
          streamDeck.logger.warn(`${SteamLibrary.debugPrefix} Skipping unreadable manifest ${manifestPath}: ${error}`);
          return null;
        }

        // Parse VDF structure to extract game data
        const gameData = (parsedContent as any).AppState || parsedContent;

        const game: SteamApp = {
          id: Number(gameData.appid) || 0,
          name: gameData.name || "",
          installDir: gameData.installdir || "",
          stateFlags: Number(gameData.StateFlags) || 0,
        };

        return game;
      });

      const parsedApps = await Promise.all(gamePromises);
      apps.push(...parsedApps.filter((app): app is SteamApp => app !== null && app.id > 0));
    }

    streamDeck.logger.debug(`${SteamLibrary.debugPrefix} Total apps found: ${apps.length}`);
    return apps;
  }
}

class SteamProtocol {
  private static readonly debugPrefix = "[SteamProtocol]";
  private static readonly exitTimeoutMs = 20000;
  private steamExe: string;

  // Init
  private constructor(steamExe: string) {
    this.steamExe = steamExe;
  }

  static async create(steamExe: string): Promise<SteamProtocol> {
    streamDeck.logger.debug(`${SteamProtocol.debugPrefix} Creating instance...`);

    return new SteamProtocol(steamExe);
  }

  // Steam control
  /**
   * Start Steam, optionally signed in as one of the accounts remembered on this PC.
   * Switching account restarts Steam.
   */
  async startSteam(accountName?: string): Promise<void> {
    if (accountName) {
      streamDeck.logger.info(`${SteamProtocol.debugPrefix} Starting Steam as user '${accountName}'...`);

      const steamRunning = await this.isSteamRunning();
      streamDeck.logger.info(`${SteamProtocol.debugPrefix} Steam status: ${steamRunning}`);

      if (steamRunning) {
        await this.exitSteam();
        const exited = await this.waitForSteamExit(SteamProtocol.exitTimeoutMs);

        if (!exited) {
          throw new Error(`Steam did not exit within ${SteamProtocol.exitTimeoutMs} ms`);
        }
      }

      // Nothing may follow the account: Steam would take it for the password, forget
      // the remembered sign-in and ask for Steam Guard.
      await this.runSteam(["-login", accountName]);
    } else {
      streamDeck.logger.info(`${SteamProtocol.debugPrefix} Starting Steam...`);
      await open(this.steamExe, { wait: false });
    }
  }

  private async runSteam(args: string[]): Promise<void> {
    await openApp(this.steamExe, { arguments: args.map(escapeArgument) });
  }

  async exitSteam(): Promise<void> {
    streamDeck.logger.info(`${SteamProtocol.debugPrefix} Exiting Steam...`);
    await open("steam://exit");
  }

  // Big Picture
  async launchBigPicture(): Promise<void> {
    streamDeck.logger.debug(`${SteamProtocol.debugPrefix} Launching Big Picture mode...`);
    await open("steam://open/bigpicture");
  }

  async exitBigPicture(): Promise<void> {
    streamDeck.logger.debug(`${SteamProtocol.debugPrefix} Exiting Big Picture mode...`);
    await open("steam://close/bigpicture");
  }

  async isSteamRunning(): Promise<boolean> {
    return isProcessRunning("steam.exe");
  }

  // App actions
  async launchApp(id: string, params?: string): Promise<void> {
    const args = splitArguments(params ?? "");
    if (args.length === 0) {
      await open(`steam://launch/${id}`);
      return;
    }

    // Not a link: `steam://launch` drops parameters, and `steam://run` asks about them every time.
    await this.runSteam(["-applaunch", id, ...args]);
  }

  async launchShortcut(gameId: string): Promise<void> {
    await open(`steam://rungameid/${gameId}`);
  }

  async openAppNews(id: string): Promise<void> {
    await open(`steam://appnews/${id}`);
  }

  async openAppProperties(id: string): Promise<void> {
    await open(`steam://gameproperties/${id}`);
  }

  async openAppStore(id: string): Promise<void> {
    await open(`steam://store/${id}`);
  }

  async openAppCommunity(id: string): Promise<void> {
    await open(`steam://url/GameHub/${id}`);
  }

  async validateApp(id: string): Promise<void> {
    await open(`steam://validate/${id}`);
  }

  async installApp(id: string): Promise<void> {
    await open(`steam://install/${id}`);
  }

  // Game recording
  async openRecording(gameId: string): Promise<void> {
    await open(`steam://open/recording/${gameId}`);
  }

  async openMedia(): Promise<void> {
    await open("steam://open/media");
  }

  // Helpers
  private async waitForSteamExit(timeoutMs: number): Promise<boolean> {
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      const steamRunning = await this.isSteamRunning();

      if (!steamRunning) {
        return true;
      }

      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    return false;
  }
}

class SteamUsers {
  private static readonly debugPrefix = "[SteamUsers]";

  private _loggedInUsers: SteamUser[] = [];

  // Init
  private constructor() {}

  static async create(steamPath: string): Promise<SteamUsers> {
    streamDeck.logger.debug(`${SteamUsers.debugPrefix} Creating instance...`);

    const users = new SteamUsers();
    await users.initialize(steamPath);

    return users;
  }

  get loggedInUsers(): SteamUser[] {
    return this._loggedInUsers;
  }

  private async initialize(steamPath: string): Promise<void> {
    this._loggedInUsers = await this.parseUsersVDF(steamPath);
  }

  private async getUserAvatar(steamPath: string, steamId64: string): Promise<string> {
    const avatarPath = path.join(steamPath, "config", "avatarcache", `${steamId64}.png`);

    try {
      const base64 = await fs.readFile(avatarPath, "base64");
      return `data:image/png;base64,${base64}`;
    } catch {
      // Not every account has a cached avatar - the action keeps its default icon.
      streamDeck.logger.debug(`${SteamUsers.debugPrefix} No cached avatar for ${steamId64}`);
      return "";
    }
  }

  private async parseUsersVDF(steamPath: string): Promise<SteamUser[]> {
    let vdfFileContent: string;

    const vdfPath = path.join(steamPath, "config", "loginusers.vdf");
    streamDeck.logger.debug(`${SteamUsers.debugPrefix} Config path: ${vdfPath}`);

    try {
      vdfFileContent = await fs.readFile(vdfPath, "utf-8");
    } catch {
      streamDeck.logger.error(`${SteamUsers.debugPrefix} Failed to read: ${vdfPath}`);
      return [];
    }

    let usersData: Record<string, unknown>;
    try {
      const parsedContent = VDF.parse(vdfFileContent) as any;
      usersData = parsedContent?.users || parsedContent || {};
    } catch (error) {
      streamDeck.logger.error(`${SteamUsers.debugPrefix} Failed to parse ${vdfPath}: ${error}`);
      return [];
    }

    const userPromises = Object.entries(usersData)
      .filter(([, value]) => typeof value === "object" && value !== null)
      .map(async ([steamId64, value]) => {
        const entry = value as any;
        return {
          steamId64: steamId64,
          accountName: entry.AccountName || "",
          personaName: entry.PersonaName || "",
          avatarBase64: await this.getUserAvatar(steamPath, steamId64),
        };
      });

    return Promise.all(userPromises);
  }
}

export class Steam {
  private static readonly debugPrefix = "[Steam]";

  private registry: SteamUserRegistry;
  private library: SteamLibrary;
  private users: SteamUsers;
  private protocol: SteamProtocol;
  private api: SteamCMD;

  // Init
  private constructor(
    registry: SteamUserRegistry,
    library: SteamLibrary,
    users: SteamUsers,
    protocol: SteamProtocol,
    api: SteamCMD,
  ) {
    this.registry = registry;
    this.library = library;
    this.users = users;
    this.protocol = protocol;
    this.api = api;
  }

  static async create(): Promise<Steam> {
    streamDeck.logger.debug(`${Steam.debugPrefix} Creating instance...`);

    const registry = await SteamUserRegistry.create();
    const api = new SteamCMD();
    const library = await SteamLibrary.create(registry.steamPath, api);
    const users = await SteamUsers.create(registry.steamPath);
    const protocol = await SteamProtocol.create(registry.steamExe);

    return new Steam(registry, library, users, protocol, api);
  }

  // Registry
  getSteamPath(): string {
    return this.registry.steamPath;
  }

  /**
   * Log in which Steam reports apps starting/stopping and Big Picture being toggled.
   */
  getProcessLogPath(): string {
    return path.join(this.registry.steamPath, "logs", "gameprocess_log.txt");
  }

  /**
   * Log in which Steam reports which account signs in.
   */
  getConnectionLogPath(): string {
    return path.join(this.registry.steamPath, "logs", "connection_log.txt");
  }

  /**
   * Log in which Steam reports apps needing, getting and finishing updates.
   */
  getContentLogPath(): string {
    return path.join(this.registry.steamPath, "logs", "content_log.txt");
  }

  /**
   * Log in which Steam reports game recording: sessions, recordings and saved clips.
   */
  getStreamingLogPath(): string {
    return path.join(this.registry.steamPath, "logs", "streaming_log.txt");
  }

  /**
   * The game recording hotkeys of the account signed in (else the one remembered last),
   * as set in Steam: Steam stores only those changed from its defaults.
   */
  async getRecordingHotkeys(): Promise<RecordingHotkeys> {
    let accountId = await this.getActiveAccountId();
    if (accountId === 0) {
      const user = this.getLoggedInUsers().find((u) => u.accountName === this.getAutoLoginUser());
      accountId = user ? Number(BigInt(user.steamId64) & 0xffffffffn) : 0;
    }

    let settings: Record<string, unknown> = {};
    if (accountId !== 0) {
      const file = path.join(this.registry.steamPath, "userdata", String(accountId), "config", "localconfig.vdf");
      try {
        const config = VDF.parse(await fs.readFile(file, "utf-8")) as any;
        settings = config?.UserLocalConfigStore?.GameRecording ?? {};
      } catch (error) {
        streamDeck.logger.warn(`${Steam.debugPrefix} Cannot read the recording hotkeys: ${error}`);
      }
    }

    const hotkey = (name: string, fallback: Hotkey | null): Hotkey | null => {
      if (!(name in settings)) return fallback;
      const parsed = parseSteamHotkey(settings[name]);
      if (parsed === undefined) {
        streamDeck.logger.warn(`${Steam.debugPrefix} Unknown hotkey ${name}: ${JSON.stringify(settings[name])}`);
        return fallback;
      }
      return parsed;
    };

    return {
      toggle: hotkey("ToggleKey", DEFAULT_RECORDING_HOTKEYS.toggle),
      marker: hotkey("MarkerKey", DEFAULT_RECORDING_HOTKEYS.marker),
      instantClip: hotkey("InstantClipKey", DEFAULT_RECORDING_HOTKEYS.instantClip),
    };
  }

  /**
   * The update state of every installed app that has one (what its manifest said
   * when the library was read, corrected by what Steam logged since), and the
   * chunk counts of the depots Steam recently started downloading.
   */
  async getUpdateStates(): Promise<{ states: Map<string, AppUpdateState>; depotChunks: Map<string, number> }> {
    const states = new Map<string, AppUpdateState>();
    for (const app of this.library.installedApps) {
      states.set(String(app.id), updateStateFromFlags(app.stateFlags));
    }

    const logged = await readContentLog(this.getContentLogPath());
    for (const [appId, state] of logged.states) {
      states.set(appId, state);
    }

    return { states, depotChunks: logged.depotChunks };
  }

  /**
   * How far the download of an app is (0 to 1), or `null` when Steam keeps no
   * download state for it. `depotChunks` is what Steam logged (see `getUpdateStates`).
   */
  async getDownloadProgress(appId: string, depotChunks: ReadonlyMap<string, number>): Promise<number | null> {
    if (!/^\d+$/.test(appId)) return null;

    for (const folder of this.library.libraryFolders) {
      const progress = await readDownloadProgress(path.join(folder.path, "downloading"), appId, depotChunks);
      if (progress !== null) return progress;
    }

    return null;
  }

  getSteamExe(): string {
    return this.registry.steamExe;
  }

  getAutoLoginUser(): string {
    return this.registry.autoLoginUser;
  }

  // Library
  getLibraryFolders(): SteamLibraryFolders[] {
    return this.library.libraryFolders;
  }

  getInstalledApps(): SteamApp[] {
    return this.library.installedApps;
  }

  /** Non-Steam games added to Steam ("Add a Non-Steam Game"), on any account. */
  getShortcuts(): SteamShortcut[] {
    return this.library.shortcuts;
  }

  // Users
  getLoggedInUsers(): SteamUser[] {
    return this.users.loggedInUsers;
  }

  // Steam control
  async startSteam(accountName?: string): Promise<void> {
    latestRequest++;
    await this.protocol.startSteam(accountName);
  }

  async exitSteam(): Promise<void> {
    await this.protocol.exitSteam();
  }

  async isSteamRunning(): Promise<boolean> {
    return this.protocol.isSteamRunning();
  }

  /**
   * ID of the app Steam is currently running, or `"0"` when none is. A non-Steam game
   * goes by its game ID (see `SteamShortcut`).
   */
  async getRunningAppId(): Promise<string> {
    const registry = await readRegistryKey(STEAM_REGISTRY_KEY);
    const appId = typeof registry?.RunningAppID === "number" ? registry.RunningAppID : 0;
    const shortcuts = this.getShortcuts();
    if (appId !== 0) return shortcuts.find((s) => s.appId === appId)?.gameId ?? String(appId);
    if (shortcuts.length === 0) return "0";

    // Steam keeps the running app in the registry only for its own games; for a
    // non-Steam game it is in its log.
    const running = await readRunningApps(this.getProcessLogPath());
    return shortcuts.find((s) => running.has(s.gameId))?.gameId ?? "0";
  }

  /**
   * ID of the account signed in to the running client, or `0` when none is.
   */
  async getActiveAccountId(): Promise<number> {
    const registry = await readRegistryKey(`${STEAM_REGISTRY_KEY}\\ActiveProcess`);
    const accountId = registry?.ActiveUser;
    return typeof accountId === "number" ? accountId : 0;
  }

  // Big Picture
  async isBigPictureRunning(): Promise<boolean> {
    // Steam exposes no registry value for Big Picture, and asking Windows for window
    // titles can take seconds, so go by what Steam last logged.
    return readBigPictureState(this.getProcessLogPath());
  }

  async launchBigPicture(): Promise<void> {
    await this.protocol.launchBigPicture();
  }

  async exitBigPicture(): Promise<void> {
    await this.protocol.exitBigPicture();
  }

  /**
   * Launch an app. With `accountName`, the app is launched as that account:
   * if Steam is signed in as someone else (or is closed), Steam is restarted
   * as that account first.
   */
  async launchApp(id: string, params?: string, accountName?: string): Promise<void> {
    const request = ++latestRequest;
    if (accountName && !(await this.isSignedInAs(accountName))) {
      await this.protocol.startSteam(accountName);
      if (!(await this.waitForSignIn(accountName, request))) return;
    }

    if (isShortcutId(id)) {
      // Steam starts a non-Steam game with the launch options set for it in Steam.
      if (params?.trim()) streamDeck.logger.warn(`${Steam.debugPrefix} Ignoring parameters for non-Steam game ${id}`);
      await this.protocol.launchShortcut(id);
    } else {
      await this.protocol.launchApp(id, params);
    }
  }

  /**
   * Wait until Steam is signed in as the given account; the user may have to confirm
   * it first. Resolves to `false` when something else was started meanwhile.
   */
  private async waitForSignIn(accountName: string, request: number): Promise<boolean> {
    const user = this.getLoggedInUsers().find((u) => u.accountName.toLowerCase() === accountName.toLowerCase());
    if (!user) throw new Error(`Account '${accountName}' is not remembered on this PC`);

    const accountId = Number(BigInt(user.steamId64) & 0xffffffffn);
    const deadline = Date.now() + SIGN_IN_TIMEOUT_MS;
    while (request === latestRequest) {
      if ((await this.getActiveAccountId()) === accountId) return request === latestRequest;
      if (Date.now() >= deadline) throw new Error(`Steam did not sign in as '${accountName}'`);

      await new Promise((resolve) => setTimeout(resolve, SIGN_IN_CHECK_MS));
    }
    return false;
  }

  /**
   * Ask the app to close, if Steam is running it. Resolves to `false` when there was
   * nothing to ask.
   */
  async closeApp(id: string): Promise<boolean> {
    // Asked again right before: process IDs of an app that is gone may belong to something else.
    if ((await this.getRunningAppId()) !== id) return false;

    const pids = await readTrackedPids(this.getProcessLogPath(), id);
    const closed = await Promise.all(pids.map((pid) => closeProcess(pid)));
    if (closed.includes(true)) return true;

    // A non-Steam game may start itself again as a new process and end the one Steam
    // started (Rocket League from Epic does, for its anti-cheat). Steam logs only the
    // first process, and the anti-cheat hides where the new one was started from, so
    // all that is left to know it by is the name of its program.
    const shortcut = isShortcutId(id) ? this.library.shortcuts.find((s) => s.gameId === id) : undefined;
    return shortcut ? closeProcessesByImage(path.win32.basename(shortcut.exe)) : false;
  }

  /**
   * Whether Steam is running and signed in as the given account.
   */
  private async isSignedInAs(accountName: string): Promise<boolean> {
    if (!(await this.isSteamRunning())) return false;

    // Read again: the account may have been switched since Steam's config was loaded.
    const registry = await readRegistryKey(STEAM_REGISTRY_KEY);
    const current = registry?.AutoLoginUser;
    return typeof current === "string" && current.toLowerCase() === accountName.toLowerCase();
  }

  async openAppNews(id: string): Promise<void> {
    await this.protocol.openAppNews(id);
  }

  async openAppProperties(id: string): Promise<void> {
    await this.protocol.openAppProperties(id);
  }

  async openAppStore(id: string): Promise<void> {
    await this.protocol.openAppStore(id);
  }

  async openAppCommunity(id: string): Promise<void> {
    await this.protocol.openAppCommunity(id);
  }

  async validateApp(id: string): Promise<void> {
    await this.protocol.validateApp(id);
  }

  /** Open Steam's install dialog for an app that is not installed. */
  async installApp(id: string): Promise<void> {
    await this.protocol.installApp(id);
  }

  /**
   * Whether a non-Steam game can still be started: it is still added to Steam (read
   * again, it may have been removed since) and its program is still there. A program
   * given without a full path is found by Windows, so it is taken to be there.
   */
  async isShortcutPlayable(gameId: string): Promise<boolean> {
    await this.library.reloadShortcuts();
    const shortcut = this.library.shortcuts.find((s) => s.gameId === gameId);
    if (!shortcut) return false;
    if (!path.win32.isAbsolute(shortcut.exe)) return true;

    try {
      await fs.access(shortcut.exe);
      return true;
    } catch {
      return false;
    }
  }

  /** Open Steam's recording of a game, to replay it or cut a clip from it. */
  async openRecording(gameId: string): Promise<void> {
    await this.protocol.openRecording(gameId);
  }

  /** Open Steam's clips and screenshots. */
  async openMedia(): Promise<void> {
    await this.protocol.openMedia();
  }

  // Library - Icons
  async getAppIconBase64(appId: string): Promise<string | null> {
    return this.library.getAppIconBase64(appId);
  }

  // Library - App lookup
  getAppById(appId: string): SteamApp | SteamShortcut | undefined {
    if (isShortcutId(appId)) return this.library.shortcuts.find((s) => s.gameId === appId);
    return this.library.installedApps.find((a) => a.id.toString() === appId);
  }
}
