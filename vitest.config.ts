import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  // Actions are decorated classes, which Node cannot run as they are.
  oxc: { decorator: { legacy: true } },
  test: {
    environment: "node",

    // Replaces the Stream Deck SDK with a stub (see test/setup.ts)
    setupFiles: ["test/setup.ts"],

    // Include test files
    include: ["test/**/*.{test,spec}.{js,ts}"],

    // test/integration needs a real Steam installation, so it is skipped on CI runners.
    exclude: process.env.CI ? [...configDefaults.exclude, "test/integration/**"] : configDefaults.exclude,

    // Global test APIs (describe, it, expect, etc.) without imports
    globals: true,

    // Coverage configuration
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.d.ts", "src/**/*.test.ts", "src/**/*.spec.ts"],
    },

    // Mock timers and functions
    mockReset: true,
    clearMocks: true,
    restoreMocks: true,
  },
});
