# Superior Steam

A Stream Deck plugin for controlling the Steam client on Windows.

## Actions

- **Big Picture** – toggle Big Picture mode; the key reflects the current state.
- **App** – pick an installed app and launch it (with optional launch parameters), or open its news, properties, store page, community hub, or validate its files. An app can be launched as a specific account remembered on this PC; Steam is restarted as that account if someone else is signed in. The key shows the app's icon. A press, a double press and holding the key can each have their own action. By default, a double press opens the game's news, and holding the key of the game being played for two seconds closes the game, the same way its window's close button does. Non-Steam games added to Steam are listed too: Steam launches them with the launch options set in Steam, so the Steam overlay and Steam Input work. Steam has no news, store or community pages for them.
- **Launch account** – start Steam signed in as one of the accounts remembered on this PC. The key shows the account's avatar, optionally with the avatar frame equipped on Steam, and animated: the frame, and the avatar itself when the account has an animated avatar. An avatar or frame changed on Steam shows up on the key by itself.
- **Recording** – Steam's game recording: start and save a clip of the game being played, add a timeline marker, save an instant clip, or open what Steam recorded. By default a press starts a clip and the next press saves it (when Steam records in the background; otherwise it starts and stops a recording), a double press adds a marker, and holding the key opens the game's recording. The key shows whether Steam records the game, how long the clip runs, and when a clip was saved.
- **Now playing** – for the Infobar of a Stream Deck Neo: the game being played, with its status as friends see it, the session time and a clock; otherwise the download in progress; otherwise the game played last and how long ago. While Steam is off, it shows a clock and the date.

App icons are in colour; while Steam runs an app, only that app's key keeps its colour. An app that needs an update shows a download badge. While Steam downloads it, the key turns gray and fills up with the icon's colours like water, with the percentage on top; a paused download keeps its level and shows a pause sign. Big Picture and account keys are grayed out while Steam is not running.

## Requirements

- Windows 10 or later
- Stream Deck 7.6 or later
- Steam installed

## Development

```
npm ci
npm run watch      # build on change and restart the plugin
npm run typecheck
npm run test:run   # includes integration tests that need a local Steam installation
npm run build
npm run validate
```

To use the development build, link the plugin folder once:

```
npx streamdeck link com.humhunch.superior-steam.sdPlugin
```

## Releasing

Push a tag such as `v0.2.0`. GitHub Actions builds the plugin, sets the manifest version to `0.2.0.0`, and publishes a GitHub Release with the `.streamDeckPlugin` file.

## Notes

- App icons are resolved through `api.steamcmd.net` the first time an app is used and remembered afterwards; offline, the small icon from Steam's local cache is used. A non-Steam game shows the icon chosen for it in Steam, else the icon of its program.
- Account avatars follow what Steam's client notes on this PC when an avatar changes, and the account's public Steam profile for changes made elsewhere; the equipped avatar frame and animated avatar come from Steam's web API. While an account key is visible, Steam is asked about the avatar every 30 seconds and about the equipped items every 10 seconds.
- While a game runs and Now playing is visible, the account's public Steam mini profile is read every 10 seconds for the game's status. An account that hides its game details shows none.
- Steam can only be told to record through its hotkeys, so the Recording key presses the ones set in Steam (Settings › Game Recording; Ctrl+F11 and Ctrl+F12 by default). They reach the game while it is the window in front. What Steam records is read from its streaming log.
- This project is not affiliated with or endorsed by Valve.

## License

[MIT](LICENSE). This does not cover third-party material in the repository: `ui/shared/sdpi-components.js` keeps the license in its header, and the Elgato logo in `imgs/plugin` belongs to Corsair Memory, Inc.
