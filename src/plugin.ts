import streamDeck from "@elgato/streamdeck";

import { BigPicture } from "./actions/big-picture";
import { LaunchAccount } from "./actions/launch-account";
import { App } from "./actions/app";
import { NowPlaying } from "./actions/now-playing";
import { Recording } from "./actions/recording";
import { SteamCMD } from "./services/steam-cmd";
import { AppUpdateState, parseContentLogLine, parseDepotChunksLine } from "./services/steam-content";
import { LogFollower, SteamLogWatcher } from "./services/steam-log";
import {
  getSteamRunning,
  resetSteam,
  setSteamRunning,
  syncGlobalSettings,
  tryGetSteam,
} from "./services/steam-singleton";
import { isProcessRunning } from "./services/windows";

streamDeck.logger.setLevel("info");

// Last line of defence: a stray rejection must never take the plugin process down.
process.on("unhandledRejection", (reason) => {
  streamDeck.logger.error(`Unhandled rejection: ${reason}`);
});
process.on("uncaughtException", (error) => {
  streamDeck.logger.error(`Uncaught exception: ${error?.stack ?? error}`);
});

// Register actions
const appAction = new App();
const bigPictureAction = new BigPicture();
const launchAccountAction = new LaunchAccount();
const nowPlayingAction = new NowPlaying();
const recordingAction = new Recording();

streamDeck.actions.registerAction(bigPictureAction);
streamDeck.actions.registerAction(appAction);
streamDeck.actions.registerAction(launchAccountAction);
streamDeck.actions.registerAction(nowPlayingAction);
streamDeck.actions.registerAction(recordingAction);

async function refreshAllIcons(steamRunning: boolean): Promise<void> {
  await Promise.all([
    appAction.refresh(steamRunning),
    bigPictureAction.refresh(steamRunning),
    launchAccountAction.refresh(steamRunning),
    nowPlayingAction.update(),
    recordingAction.refresh(steamRunning),
  ]);
}

// Every `steam://` link starts a short-lived steam.exe that hands the request to the
// running client and exits, so Stream Deck reports a launch and a termination for it.
// Neither says anything about the client itself and both are ignored.
// Steam's registry value for the running app can trail its log by a moment.
const RUNNING_APP_RECHECK_MS = 1000;

let logWatcher: SteamLogWatcher | null = null;

/**
 * Follow Steam's process log, so keys react to an app starting/stopping and to
 * Big Picture as soon as Steam reports it, instead of checking over and over.
 */
function watchSteamLog(file: string): void {
  logWatcher?.stop();

  logWatcher = new SteamLogWatcher(file, (event) => {
    if (event.type === "uiMode") {
      void bigPictureAction.setBigPicture(event.bigPicture);
      void nowPlayingAction.update(); // also logged once an account has signed in
      return;
    }

    void appAction.appsChanged(event.stoppedAppIds);
    void nowPlayingAction.update();
    setTimeout(() => {
      void appAction.checkRunningApp();
      void nowPlayingAction.update();
    }, RUNNING_APP_RECHECK_MS);
  });
  logWatcher.start();
}

let contentLogFollower: LogFollower | null = null;

/**
 * Follow Steam's content log, so app keys show an update being needed, running,
 * paused or finished as soon as Steam reports it.
 */
function watchContentLog(file: string): void {
  contentLogFollower?.stop();

  contentLogFollower = new LogFollower(file, (lines) => {
    // An update logs many state changes at once; only the last one per app matters.
    const changes = new Map<string, AppUpdateState>();
    let depotStarted = false;
    for (const line of lines) {
      const change = parseContentLogLine(line);
      if (change) changes.set(change.appId, change.state);

      if (parseDepotChunksLine(line)) depotStarted = true;
    }

    if (changes.size > 0 || depotStarted) {
      void appAction.updateStatesChanged(changes, depotStarted);
      void nowPlayingAction.update();
    }
  });
  contentLogFollower.start();
}

let streamingLogFollower: LogFollower | null = null;

/**
 * Follow Steam's streaming log, so recording keys show Steam recording and saving clips.
 */
function watchStreamingLog(file: string): void {
  streamingLogFollower?.stop();

  streamingLogFollower = new LogFollower(file, (lines) => void recordingAction.logged(lines));
  streamingLogFollower.start();
}

streamDeck.system.onApplicationDidLaunch(async () => {
  if (getSteamRunning()) return;

  streamDeck.logger.info("Steam launched");
  try {
    // Re-read registry, library and users - they may have changed while Steam was closed.
    resetSteam();
    setSteamRunning(true);
    await refreshAllIcons(true);
  } catch (error) {
    streamDeck.logger.error(`Failed to handle Steam launch: ${error}`);
  }
});

streamDeck.system.onApplicationDidTerminate(async () => {
  try {
    if (await isProcessRunning("steam.exe")) return;

    streamDeck.logger.info("Steam terminated");
    setSteamRunning(false);
    await refreshAllIcons(false);
  } catch (error) {
    streamDeck.logger.error(`Failed to handle Steam termination: ${error}`);
  }
});

// Connect to Stream Deck and initialize Steam library
streamDeck
  .connect()
  .then(async () => {
    // Restore known app icon hashes so icons work without network access.
    const globalSettings = await streamDeck.settings.getGlobalSettings<PluginGlobalSettings>();
    SteamCMD.seedClientIcons(globalSettings.clientIcons);
    SteamCMD.onClientIconsChanged((clientIcons) => {
      syncGlobalSettings({ clientIcons }).catch((error) => {
        streamDeck.logger.warn(`Failed to persist client icons: ${error}`);
      });
    });

    const steam = await tryGetSteam();
    const steamRunning = steam ? await steam.isSteamRunning() : false;

    if (steam) {
      watchSteamLog(steam.getProcessLogPath());
      watchContentLog(steam.getContentLogPath());
      watchStreamingLog(steam.getStreamingLogPath());
    }

    setSteamRunning(steamRunning);
    await refreshAllIcons(steamRunning);

    streamDeck.logger.info(`Steam initialized: available=${steam !== null}, running=${steamRunning}`);
  })
  .catch((error) => {
    streamDeck.logger.error(`Failed to initialize Steam: ${error}`);
  });
