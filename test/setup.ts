import { vi } from "vitest";

// The Stream Deck SDK expects to run inside the plugin folder (it reads
// manifest.json and writes log files on import). Services only need the logger.
vi.mock("@elgato/streamdeck", () => {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  return {
    default: {
      logger,
      settings: {
        getGlobalSettings: vi.fn(async () => ({})),
        setGlobalSettings: vi.fn(async () => undefined),
      },
    },
  };
});
