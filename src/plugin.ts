import streamDeck, { LogLevel } from "@elgato/streamdeck";

import { BigPicture } from "./actions/big-picture";
import { LaunchAccount } from "./actions/launch-account";
import { App } from "./actions/app";
import {
  getSteam,
  resetSteam,
  syncGlobalSettings,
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
const launchAccountAction = new LaunchAccount();

streamDeck.actions.registerAction(new BigPicture());
streamDeck.actions.registerAction(appAction);
streamDeck.actions.registerAction(launchAccountAction);

async function refreshAllIcons(steamRunning: boolean): Promise<void> {
  await Promise.all([
    appAction.refresh(steamRunning),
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
    await syncGlobalSettings({ steamRunning: false, autoLoginUser: undefined });
    await refreshAllIcons(false);
  } catch (error) {
    streamDeck.logger.error(`Failed to handle Steam termination: ${error}`);
  }
});

// Connect to Stream Deck and initialize Steam library
streamDeck
  .connect()
  .then(async () => {
    const steam = await getSteam();
    const steamRunning = await steam.isSteamRunning();
    const autoLoginUser = steam.getAutoLoginUser();
    const steamPath = steam.getSteamPath();

    await syncGlobalSettings({
      steamRunning,
      autoLoginUser,
      steamPath,
    });

    streamDeck.logger.info(`Steam initialized: running=${steamRunning}`);
  })
  .catch((error) => {
    streamDeck.logger.error(`Failed to initialize Steam: ${error}`);
  });
