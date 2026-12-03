/// <reference path="../../src/types/steam.d.ts" />
import { describe, it, expect, vi, afterEach } from "vitest";
import { Steam } from "../../src/services/steam";

describe("Integration: app icon without network", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("falls back to Steam's local library cache when the API is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    const steam = await Steam.create();
    const icons = await Promise.all(
      steam.getInstalledApps().map((app) => steam.getAppIconBase64(String(app.id))),
    );

    if (icons.length === 0) return;
    // Not every app has a cached icon, but at least one installed app should.
    expect(icons.some((icon) => icon?.startsWith("data:image/jpeg;base64,"))).toBe(true);
  });
});
