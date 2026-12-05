import fs from "fs";
import path from "path";
import { expect, it } from "vitest";

type Item = { key: string; rect: [x: number, y: number, width: number, height: number]; zOrder?: number };

const dir = path.join(__dirname, "../com.humhunch.superior-steam.sdPlugin/layouts");

// Stream Deck shows nothing at all for a layout that breaks these rules, and `streamdeck validate` does not check them.
it.each(fs.readdirSync(dir))("%s has no items outside the Infobar or on top of each other", (file) => {
  const { items } = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as { items: Item[] };

  const problems = items.flatMap((a, i) => {
    const [x, y, width, height] = a.rect;
    const outside = x < 0 || y < 0 || x + width > 232 || y + height > 50;
    const overlapped = items.slice(i + 1).filter(({ rect, zOrder = 0 }) => {
      const apart = x + width <= rect[0] || rect[0] + rect[2] <= x || y + height <= rect[1] || rect[1] + rect[3] <= y;
      return !apart && zOrder === (a.zOrder ?? 0);
    });
    return [...(outside ? [`${a.key} is outside`] : []), ...overlapped.map((b) => `${a.key} overlaps ${b.key}`)];
  });

  expect(problems).toEqual([]);
});
