import streamDeck, { LogLevel } from "@elgato/streamdeck";

import { BigPicture } from "./actions/big-picture";
import { LaunchAccount } from "./actions/launch-account";
import { App } from "./actions/app";
import { SteamCMD } from "./services/steam-cmd";
import {
  resetSteam,
  syncGlobalSettings,
  tryGetSteam,
} from "./services/steam-singleton";

streamDeck.logger.setLevel(LogLevel.INFO);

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

streamDeck.actions.registerAction(bigPictureAction);
streamDeck.actions.registerAction(appAction);
streamDeck.actions.registerAction(launchAccountAction);

async function refreshAllIcons(steamRunning: boolean): Promise<void> {
  await Promise.all([
    appAction.refresh(steamRunning),
    bigPictureAction.refresh(steamRunning),
    launchAccountAction.refresh(steamRunning),
  ]);
}

streamDeck.system.onApplicationDidLaunch(async () => {
  streamDeck.logger.info("Steam launched");
  try {
    // Re-read registry, library and users - they may have changed while Steam was closed.
    resetSteam();
    await syncGlobalSettings({ steamRunning: true });
    await refreshAllIcons(true);
  } catch (error) {
    streamDeck.logger.error(`Failed to handle Steam launch: ${error}`);
  }
});

streamDeck.system.onApplicationDidTerminate(async () => {
  streamDeck.logger.info("Steam terminated");
  try {
    await syncGlobalSettings({ steamRunning: false });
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
    const globalSettings =
      await streamDeck.settings.getGlobalSettings<PluginGlobalSettings>();
    SteamCMD.seedClientIcons(globalSettings.clientIcons);
    SteamCMD.onClientIconsChanged((clientIcons) => {
      syncGlobalSettings({ clientIcons }).catch((error) => {
        streamDeck.logger.warn(`Failed to persist client icons: ${error}`);
      });
    });

    const steam = await tryGetSteam();
    const steamRunning = steam ? await steam.isSteamRunning() : false;

    await syncGlobalSettings({ steamRunning });
    await refreshAllIcons(steamRunning);

    streamDeck.logger.info(
      `Steam initialized: available=${steam !== null}, running=${steamRunning}`,
    );
  })
  .catch((error) => {
    streamDeck.logger.error(`Failed to initialize Steam: ${error}`);
  });
