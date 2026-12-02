import { describe, expect, it } from "vitest";
import type { MyTripSummary, TripStatus } from "./api";
import { distanceKm, endReading, filterStatuses, hasSalary, magnitude, mayWriteTrip, salaryLabel, salaryState, TRIP_FILTERS, tripNews, waitingFirst } from "./closing";

const mine = (id: number, status: TripStatus): MyTripSummary => ({
  id,
  number: id,
  truckPlate: "01 A 123 BC",
  status,
  startedOn: status === "created" ? null : "2026-11-20",
  closedAt: null,
  confirmedAt: null,
  odometerStartKm: null,
  odometerEndKm: null,
  salaryMinor: status === "confirmed" ? "30000" : null,
  expensesCount: 0,
  expensesUsdMinor: "0",
  exchangesCount: 0,
});

describe("who writes into a trip", () => {
  it("the owner while it is created or on the road; once its driver has closed it, the admin alone", () => {
    for (const status of ["created", "in_transit"] as const) {
      expect(mayWriteTrip(status, "owner")).toBe(true);
      expect(mayWriteTrip(status, "admin")).toBe(true);
    }
    for (const status of ["closed_by_driver", "confirmed"] as const) {
      expect(mayWriteTrip(status, "owner")).toBe(false);
      expect(mayWriteTrip(status, "admin")).toBe(true);
    }
  });
});

describe("the odometer at the end of a trip", () => {
  it("is a whole number of kilometres, not below the reading at the start", () => {
    expect(endReading("252400", 250000)).toBe(252400);
    expect(endReading("252 400", 250000)).toBe(252400);
    expect(endReading("250000", 250000)).toBe(250000);
    expect(endReading("0", 0)).toBe(0);
  });

  it("is told apart from what is no reading, and from one below the start", () => {
    for (const text of ["", "  ", "abc", "252.4", "-5", "25240000000"]) expect(endReading(text, 250000), text).toBe("bad");
    expect(endReading("249999", 250000)).toBe("below");
    // Without a reading at the start there is nothing to be below of: the server asks for the start first.
    expect(endReading("5", null)).toBe(5);
  });

  it("gives the distance of the trip once both readings are there", () => {
    expect(distanceKm({ odometerStartKm: 250000, odometerEndKm: 252400 })).toBe(2400);
    expect(distanceKm({ odometerStartKm: 250000, odometerEndKm: null })).toBeNull();
    expect(distanceKm({ odometerStartKm: null, odometerEndKm: 252400 })).toBeNull();
  });
});

describe("the list of trips", () => {
  const trip = (id: number, status: TripStatus) => ({ id, status });

  it("offers the trips that wait for a confirmation as its first filter", () => {
    expect(TRIP_FILTERS[0]).toBe("closed_by_driver");
    expect([...TRIP_FILTERS].sort()).toEqual(["all", "closed_by_driver", "confirmed", "created", "in_transit"]);
    expect(filterStatuses("all")).toBeUndefined();
    expect(filterStatuses("closed_by_driver")).toEqual(["closed_by_driver"]);
  });

  it("puts those that wait first and shows none of them twice", () => {
    const waiting = [trip(4, "closed_by_driver"), trip(2, "closed_by_driver")];
    const page = [trip(6, "in_transit"), trip(5, "confirmed"), trip(4, "closed_by_driver"), trip(3, "created"), trip(2, "closed_by_driver"), trip(1, "confirmed")];
    expect(waitingFirst(waiting, page).map((item) => item.id)).toEqual([4, 2, 6, 5, 3, 1]);
    // A trip that was closed after the waiting ones were read is not shown out of its place: the next reading brings it up.
    expect(waitingFirst([], page).map((item) => item.id)).toEqual([6, 5, 3, 1]);
    expect(waitingFirst(waiting, [])).toEqual(waiting);
  });
});

describe("a salary", () => {
  const salary = (payableUsdMinor: string, accruedUsdMinor = "30000", paidUsdMinor = "0") => ({ accruedUsdMinor, paidUsdMinor, payableUsdMinor });

  it("is owed, settled, or owed back by the driver", () => {
    expect(salaryState(salary("10000"))).toBe("payable");
    expect(salaryState(salary("0"))).toBe("settled");
    expect(salaryState(salary("-5000"))).toBe("debt");
    expect(magnitude("-5000")).toBe("5000");
    expect(magnitude("5000")).toBe("5000");
  });

  it("is called by what is left of it, for the owner and for the driver himself", () => {
    expect(salaryLabel(salary("10000"), false)).toBe("salary.payable");
    expect(salaryLabel(salary("0"), false)).toBe("salary.payable");
    expect(salaryLabel(salary("-1"), false)).toBe("salary.debt");
    expect(salaryLabel(salary("10000"), true)).toBe("mySalary.payable");
    expect(salaryLabel(salary("0"), true)).toBe("mySalary.settled");
    expect(salaryLabel(salary("-1"), true)).toBe("mySalary.debt");
  });

  it("is worth a card only when something was ever accrued or paid", () => {
    expect(hasSalary(salary("0", "0", "0"))).toBe(false);
    expect(hasSalary(salary("0", "30000", "30000"))).toBe(true);
    expect(hasSalary(salary("-100", "0", "100"))).toBe(true);
  });
});

describe("what the driver is told about the end of his trips", () => {
  it("the trips he closed that wait for the owner", () => {
    expect(tripNews([mine(3, "in_transit"), mine(2, "closed_by_driver"), mine(1, "confirmed")])).toEqual({ waiting: [mine(2, "closed_by_driver")], confirmed: null });
    expect(tripNews([mine(2, "closed_by_driver"), mine(1, "closed_by_driver")]).waiting.map((trip) => trip.id)).toEqual([2, 1]);
  });

  it("the trip that was confirmed last, while it is the latest news", () => {
    expect(tripNews([mine(2, "confirmed"), mine(1, "confirmed")]).confirmed?.id).toBe(2);
    // A trip that is only created is no news yet.
    expect(tripNews([mine(3, "created"), mine(2, "confirmed")]).confirmed?.id).toBe(2);
    // He is on the road again: the salary of the last trip is in the card of the salary, not on top of the screen.
    expect(tripNews([mine(3, "in_transit"), mine(2, "confirmed")]).confirmed).toBeNull();
    expect(tripNews([])).toEqual({ waiting: [], confirmed: null });
  });
});
