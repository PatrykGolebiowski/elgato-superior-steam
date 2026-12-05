import { expect, it } from "vitest";

import { parseGameStatus } from "../../src/services/game-status";

const profile = (game: object): object => ({
  persona_name: "Someone",
  in_game: { name: "Game", logo: "https://example.com/store_item_assets/steam/apps/632360/capsule.jpg?t=1", ...game },
});

it("reads the status of the game being played", () => {
  expect(parseGameStatus(profile({ rich_presence: "Main Menu" }), "632360")).toBe("Main Menu");
});

it("ignores another game's status", () => {
  expect(parseGameStatus(profile({ rich_presence: "Main Menu" }), "63236")).toBeNull();
});

it("is null without a status", () => {
  for (const answer of [profile({}), profile({ rich_presence: "" }), { persona_name: "Someone" }, null]) {
    expect(parseGameStatus(answer, "632360")).toBeNull();
  }
});
