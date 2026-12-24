import { describe, expect, it } from "vitest";
import { MAP_HEIGHT, MAP_WIDTH, mapFrame, placeLabels, ROADS, TOWNS } from "./map";

describe("the drawn map of a way", () => {
  it("holds every place of the trip, north up and east to the right", () => {
    const spots = [TOWNS.tashkent, TOWNS.almaty, TOWNS.moscow];
    const at = mapFrame(spots);
    for (const spot of spots) {
      expect(at(spot).x).toBeGreaterThan(0);
      expect(at(spot).x).toBeLessThan(MAP_WIDTH);
      expect(at(spot).y).toBeGreaterThan(0);
      expect(at(spot).y).toBeLessThan(MAP_HEIGHT);
    }
    expect(at(TOWNS.moscow).x).toBeLessThan(at(TOWNS.tashkent).x);
    expect(at(TOWNS.moscow).y).toBeLessThan(at(TOWNS.tashkent).y);
  });

  it("one place alone stands in the middle", () => {
    expect(mapFrame([TOWNS.tashkent])(TOWNS.tashkent)).toEqual({ x: MAP_WIDTH / 2, y: MAP_HEIGHT / 2 });
  });

  it("names do not lie over one another, nor past the edge", () => {
    const labels = placeLabels([
      { name: "Ташкент", x: 100, y: 100 },
      { name: "Шымкент", x: 102, y: 98 },
      { name: "Андижан", x: 101, y: 99 },
      { name: "Новосибирск", x: 350, y: 60 },
    ]);
    expect(labels.map((label) => label.name)).toEqual(["Ташкент", "Шымкент", "Новосибирск"]);
    expect(labels.at(-1)!.end).toBe(true);
  });

  it("every road goes through at least two towns", () => {
    for (const road of ROADS) expect(road.length).toBeGreaterThan(1);
  });
});
