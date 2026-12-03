import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/services/steam", () => ({
  Steam: { create: vi.fn() },
}));

import { Steam } from "../../src/services/steam";
import { getSteam, tryGetSteam, resetSteam } from "../../src/services/steam-singleton";

describe("Steam singleton", () => {
  const create = vi.mocked(Steam.create);

  beforeEach(() => {
    resetSteam();
  });

  it("retries after a failed initialization instead of caching the failure", async () => {
    const instance = {} as Steam;
    create.mockRejectedValueOnce(new Error("Steam installation not found in the registry"));
    create.mockResolvedValueOnce(instance);

    await expect(getSteam()).rejects.toThrow("Steam installation not found");
    await expect(getSteam()).resolves.toBe(instance);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("initializes only once for concurrent callers", async () => {
    const instance = {} as Steam;
    create.mockResolvedValue(instance);

    const [a, b] = await Promise.all([getSteam(), getSteam()]);
    expect(a).toBe(instance);
    expect(b).toBe(instance);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("tryGetSteam resolves to null when Steam is unavailable", async () => {
    create.mockRejectedValue(new Error("boom"));

    await expect(tryGetSteam()).resolves.toBeNull();
  });
});
