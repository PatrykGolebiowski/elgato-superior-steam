import { describe, expect, it } from "vitest";
import { escapeArgument, splitArguments } from "../../src/services/steam";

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

  it("keeps quotes inside an argument together with it", () => {
    expect(splitArguments('-name="John Doe" -safe')).toEqual(["-name=John Doe", "-safe"]);
  });

  it("returns nothing for an empty command line", () => {
    expect(splitArguments("")).toEqual([]);
    expect(splitArguments("   ")).toEqual([]);
  });
});

describe("escapeArgument", () => {
  it("leaves ordinary arguments alone", () => {
    expect(escapeArgument("-windowed")).toBe("-windowed");
    expect(escapeArgument("C:\\My Games\\cfg.ini")).toBe("C:\\My Games\\cfg.ini");
  });

  it("escapes what PowerShell or the closing quote would swallow", () => {
    expect(escapeArgument("$name`")).toBe("`$name``");
    expect(escapeArgument("C:\\Games\\")).toBe("C:\\Games\\\\");
  });
});
