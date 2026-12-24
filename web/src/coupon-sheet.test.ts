import { describe, expect, it } from "vitest";
import { readSheet, type Reader } from "./coupon-sheet";
import { coordinates } from "./reference";

/** A sheet of codes that are only squares with a number in them: the reader sees a code that stands in its window whole. */
function sheet(width: number, height: number, codes: Array<{ text: string; x: number; y: number; size: number }>) {
  let window = { x: 0, y: 0 };
  const reader: Reader = (_data, w, h) => {
    const seen = codes.filter((code) => code.x >= window.x && code.y >= window.y && code.x + code.size <= window.x + w && code.y + code.size <= window.y + h);
    // Two codes in one window confuse it, as they do a real one.
    if (seen.length !== 1) return null;
    const [x, y] = [seen[0]!.x - window.x, seen[0]!.y - window.y];
    return { data: seen[0]!.text, x, y, middleX: x + seen[0]!.size / 2, middleY: y + seen[0]!.size / 2 };
  };
  const read = (x: number, y: number) => {
    window = { x, y };
    return new Uint8ClampedArray();
  };
  return { pixels: { width, height, read }, reader };
}

describe("reading a sheet of coupons", () => {
  it("finds every code once, row by row, though a row is not quite level", async () => {
    const codes = Array.from({ length: 20 }, (_, index) => ({ text: `TEST-CODE-${String(index).padStart(2, "0")}`, x: 40 + (index % 4) * 390, y: 60 + Math.floor(index / 4) * 420 + (index % 4) * 8, size: 240 }));
    const { pixels, reader } = sheet(1600, 2200, codes);
    const counts: number[] = [];
    expect(await readSheet(pixels, reader, (count) => counts.push(count), new AbortController().signal)).toEqual(codes.map((code) => code.text));
    expect(counts.at(-1)).toBe(20);
  });
  it("does not take a scrap for a code", async () => {
    const { pixels, reader } = sheet(1000, 1000, [{ text: "12", x: 100, y: 100, size: 200 }]);
    expect(await readSheet(pixels, reader, () => {}, new AbortController().signal)).toEqual([]);
  });
});

describe("a place copied from a map", () => {
  it("is a latitude and a longitude", () => {
    expect(coordinates(" 41.31100, 69.27900 ")).toEqual({ lat: 41.311, lng: 69.279 });
    expect(coordinates("41.3 69.2")).toEqual({ lat: 41.3, lng: 69.2 });
    expect(coordinates("-33.9;18.4")).toEqual({ lat: -33.9, lng: 18.4 });
  });
  it("is nothing else", () => {
    for (const text of ["", "Ташкент", "41.3", "95, 20", "41.3, 190", "41,3"]) expect(coordinates(text)).toBeNull();
  });
});
