import { describe, expect, it } from "vitest";
import { splitArguments } from "../../src/services/steam";

describe("splitArguments", () => {
  it("splits on whitespace", () => {
    expect(splitArguments("-novid  -windowed -w 1280")).toEqual(["-novid", "-windowed", "-w", "1280"]);
  });

  it("keeps quoted arguments together", () => {
    expect(splitArguments('-config "C:\\My Games\\cfg.ini" -safe')).toEqual([
      "-config",
      "C:\\My Games\\cfg.ini",
      "-safe",
    ]);
  });

  it("returns nothing for an empty command line", () => {
    expect(splitArguments("")).toEqual([]);
    expect(splitArguments("   ")).toEqual([]);
  });
});
