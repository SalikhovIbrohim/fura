import { describe, expect, it } from "vitest";
import { costMonths, partOf, yearFrom } from "./papers";

describe("what a paper costs by months", () => {
  it("from the end of the old term, or from the day it is paid", () => {
    expect(costMonths("2026-12-31", "2026-12-24", "2027-12-31")).toEqual({ from: "2027-01-01", count: 12 });
    expect(costMonths("2026-06-01", "2026-12-24", "2027-06-23")).toEqual({ from: "2026-12-24", count: 6 });
    expect(costMonths(null, "2026-12-24", "2026-12-30")).toEqual({ from: "2026-12-24", count: 1 });
    expect(costMonths("2027-01-31", "2026-12-24", "2027-01-31")).toBeNull();
  });
  it("a year later, and a part of a sum", () => {
    expect([yearFrom("2028-02-29"), yearFrom("2026-12-24")]).toEqual(["2029-02-28", "2027-12-24"]);
    expect([partOf("120000", 12), partOf("100", 3)]).toEqual(["10000", "33"]);
  });
});
