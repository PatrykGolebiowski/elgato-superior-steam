import { describe, it, expect, vi, afterEach } from "vitest";
import { SteamCMD } from "../../src/services/steam-cmd";

function apiResponse(appId: string, clienticon: string): Response {
  return new Response(
    JSON.stringify({ status: "success", data: { [appId]: { common: { clienticon } } } }),
    { status: 200 },
  );
}

describe("SteamCMD client icons", () => {
  afterEach(() => {
    SteamCMD.onClientIconsChanged(null);
    vi.unstubAllGlobals();
  });

  it("uses a seeded hash without calling the API", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    SteamCMD.seedClientIcons({ "1001": "seededhash" });

    await expect(new SteamCMD().getClientIcon("1001")).resolves.toBe("seededhash");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches an unknown hash once and reports it for persistence", async () => {
    const fetchMock = vi.fn().mockResolvedValue(apiResponse("1002", "fetchedhash"));
    vi.stubGlobal("fetch", fetchMock);
    const listener = vi.fn();
    SteamCMD.onClientIconsChanged(listener);

    const api = new SteamCMD();
    await expect(api.getClientIcon("1002")).resolves.toBe("fetchedhash");
    await expect(api.getClientIcon("1002")).resolves.toBe("fetchedhash");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0]).toMatchObject({ "1002": "fetchedhash" });
  });

  it("returns null when the API is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    await expect(new SteamCMD().getClientIcon("1003")).resolves.toBeNull();
  });
});
