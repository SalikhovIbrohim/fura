import { describe, expect, it } from "vitest";
import type { Driver, Load, Trip, TripExpense, Truck } from "./api";
import { between, byCategory, filterStatuses, freeDrivers, freeTrucks, fullPhone, inTripOrder, isOpenTrip, oddPrice, parseOdometer, parseTripNumber, phoneText, routeText, shortName, toneOf, townHints, tripState, usualSalaries } from "./trips";

const truck = (id: number, isActive = true): Truck => ({ id, plate: `01 A ${id} AA`, trailerType: "tent", tankLiters: null, make: null, year: null, normL100km: null, fridgeTankLiters: null, insuranceUntil: null, inspectionUntil: null, isActive });
const driver = (id: number, isActive = true): Driver => ({ id, name: `Водитель ${id}`, phone: null, defaultSalaryMinor: 30000, userId: null, userName: null, isActive });
const onTheRoad = (truckId: number, driverId: number): Pick<Trip, "truck" | "driver"> => ({ truck: { id: truckId, plate: "" }, driver: { id: driverId, name: "" } });

describe("who is free to take a trip", () => {
  it("a truck in use without a trip on the road", () => {
    const trucks = [truck(1), truck(2), truck(3, false), truck(4)];

    expect(freeTrucks(trucks, [onTheRoad(2, 7)]).map((item) => item.id)).toEqual([1, 4]);
    expect(freeTrucks(trucks, []).map((item) => item.id)).toEqual([1, 2, 4]);
    expect(freeTrucks(trucks, [onTheRoad(1, 7), onTheRoad(2, 8), onTheRoad(4, 9)])).toEqual([]);
  });

  it("a driver in use without a trip on the road", () => {
    const drivers = [driver(7), driver(8, false), driver(9)];

    expect(freeDrivers(drivers, [onTheRoad(2, 7)]).map((item) => item.id)).toEqual([9]);
    expect(freeDrivers(drivers, [onTheRoad(2, 70)]).map((item) => item.id)).toEqual([7, 9]);
  });

  it("the truck and the driver a trip has already stay in its lists, whatever has become of them", () => {
    expect(freeTrucks([truck(1), truck(3, false)], [onTheRoad(1, 7)], 3).map((item) => item.id)).toEqual([3]);
    expect(freeTrucks([truck(1), truck(2)], [onTheRoad(1, 7)], 1).map((item) => item.id)).toEqual([1, 2]);
    expect(freeDrivers([driver(7), driver(8, false)], [onTheRoad(1, 7)], 8).map((item) => item.id)).toEqual([8]);
  });

  it("keeps the order of the list it was given", () => {
    expect(freeTrucks([truck(5), truck(1), truck(3)], []).map((item) => item.id)).toEqual([5, 1, 3]);
  });
});

describe("the state of a trip", () => {
  it("takes loads and expenses while it is created or on the road, and not after", () => {
    expect(isOpenTrip("created")).toBe(true);
    expect(isOpenTrip("in_transit")).toBe(true);
    expect(isOpenTrip("closed_by_driver")).toBe(false);
    expect(isOpenTrip("confirmed")).toBe(false);
  });
});

describe("the odometer and the number of a trip, as typed", () => {
  it("an odometer is whole kilometres, and may be left empty", () => {
    expect(parseOdometer("412000")).toBe(412000);
    expect(parseOdometer("412 000")).toBe(412000);
    expect(parseOdometer(" 0 ")).toBe(0);
    expect(parseOdometer("")).toBeNull();
    expect(parseOdometer("   ")).toBeNull();
    expect(parseOdometer("9999999")).toBe(9_999_999);
  });

  it("refuses what is no reading", () => {
    for (const text of ["412000.5", "412,5", "-5", "km", "12km", "10000000", "1e5", "٤١٢"]) expect(parseOdometer(text), text).toBe(false);
  });

  it("a number of a trip is a whole number from 1 to what the server takes", () => {
    expect(parseTripNumber("14")).toBe(14);
    expect(parseTripNumber(" 1 000 ")).toBe(1000);
    expect(parseTripNumber("999999")).toBe(999_999);
    expect(parseTripNumber("0014")).toBe(14);
    for (const text of ["", "0", "000", "-3", "1.5", "№14", "abc", "1 000 000 км"]) expect(parseTripNumber(text), text).toBe(false);
    // A number, but one above the largest a trip may have: said as what it is.
    for (const text of ["1000000", "1 000 000", "999999999", "12345678901234567890"]) expect(parseTripNumber(text), text).toBe("limit");
  });
});

describe("a load", () => {
  const load: Load = {
    id: "0b0f6a46-58a5-4b63-9f5e-6f4b2a0d7c11",
    tripId: 3,
    documentId: "5b1f6f0e-9a53-4c1e-8a44-1d6b7c9e2f10",
    client: { id: 1, name: "Клиент" },
    fromCity: { id: 10, nameRu: "Ташкент", nameUz: "Toshkent" },
    toCity: { id: 11, nameRu: "Москва", nameUz: "Moskva" },
    loadDate: "2026-11-24",
    currency: "USD",
    amountMinor: "250000",
    usdMinor: "250000",
    paidMinor: "0",
    paymentStatus: "unpaid",
    hiddenAt: null,
    dispatcher: null,
  };
  it("reads its route in the language of the screen", () => {
    expect(routeText(load, "ru")).toBe("Ташкент → Москва");
    expect(routeText(load, "uz")).toBe("Toshkent → Moskva");
  });
});

describe("the tone of a figure", () => {
  it("is a loss below zero, a gain above it, and nothing at zero", () => {
    expect(toneOf("-1")).toBe("loss");
    expect(toneOf("-517016")).toBe("loss");
    expect(toneOf("517016")).toBe("gain");
    expect(toneOf("0")).toBe("none");
    expect(toneOf("-0")).toBe("none");
    expect(toneOf("")).toBe("none");
  });
});

describe("the list of trips", () => {
  const trip = (number: number, status: "created" | "in_transit" | "closed_by_driver") => ({ number, status });

  it("the first chip shows what is not over: those that wait first, then the road, then the ones still here", () => {
    expect(filterStatuses("all")).not.toContain("confirmed");
    expect(filterStatuses("confirmed")).toEqual(["confirmed"]);
    expect(inTripOrder([trip(5, "created"), trip(3, "in_transit"), trip(4, "in_transit"), trip(2, "closed_by_driver")]).map((item) => item.number)).toEqual([2, 4, 3, 5]);
  });

  it("says what a trip is doing", () => {
    const base = { loadsCount: 1, quietDays: null, waits: null };
    expect(tripState({ ...base, status: "created", loadsCount: 0 })).toEqual({ tone: "wait", key: "trip.state.empty" });
    expect(tripState({ ...base, status: "created" }).tone).toBe("plain");
    expect(tripState({ ...base, status: "in_transit" }).tone).toBe("go");
    expect(tripState({ ...base, status: "in_transit", quietDays: 3 })).toEqual({ tone: "wait", key: "trip.state.quiet", days: 3 });
    expect(tripState({ ...base, status: "closed_by_driver", waits: "rest" })).toEqual({ tone: "wait", key: "trip.state.rest" });
    expect(tripState({ ...base, status: "confirmed" }).tone).toBe("plain");
  });

  it("a name is short on a card", () => {
    expect(shortName("Алишер  Каримов")).toBe("Алишер К.");
    expect(shortName("Алишер")).toBe("Алишер");
  });
});

describe("the forms of a trip", () => {
  it("offers the known towns while one is typed, and none once it is there", () => {
    const towns = ["Самара", "Самарканд", "Самбор", "Самтредиа", "Москва"];
    expect(townHints("сам", towns)).toEqual(["Самара", "Самарканд", "Самбор"]);
    expect(townHints("самара", towns)).toEqual([]);
    expect(townHints(" ", towns)).toEqual([]);
  });

  it("a phone of nine digits is one of Uzbekistan, and is read in groups", () => {
    expect(fullPhone("90 000-10-05")).toBe("+998900001005");
    expect(fullPhone("+7 900 000 10 05")).toBe("+79000001005");
    expect(phoneText("+998900001005")).toBe("+998\u{A0}90\u{A0}000\u{A0}10\u{A0}05");
    expect(phoneText("+375290000000")).toBe("+375290000000");
  });

  it("asks about a price with a digit too few or too many, in the currencies it knows", () => {
    expect(oddPrice("4200", 2, "USD")).toBe(true);
    expect(oddPrice("420000", 2, "USD")).toBe(false);
    expect(oddPrice("4200000", 2, "USD")).toBe(true);
    expect(oddPrice("420000", 0, "UZS")).toBe(true);
    expect(oddPrice("1", 2, "CNY")).toBe(false);
  });

  it("offers the salaries of the driver first, and says what he had the last time", () => {
    const paid = (number: number, id: number, salaryMinor: string) => ({ number, salaryMinor, driver: { id, name: "" } });
    const trips = [paid(1, 7, "40000"), paid(2, 8, "70000"), paid(3, 7, "50000"), paid(4, 7, "0"), paid(5, 8, "60000"), paid(6, 8, "45000")];
    expect(usualSalaries(trips, 7)).toEqual({ last: "50000", offers: ["40000", "45000", "50000", "60000"] });
    expect(usualSalaries([], 7)).toEqual({ last: null, offers: [] });
  });
});

describe("the page of a trip", () => {
  it("adds up the expenses of a kind, the dearest first", () => {
    const expense = (id: number, usdMinor: string) => ({ category: { id }, usdMinor }) as unknown as TripExpense;
    expect(byCategory([expense(1, "100"), expense(2, "900"), expense(1, "300")]).map((group) => [group.category.id, group.usdMinor, group.expenses.length])).toEqual([
      [2, "900", 1],
      [1, "400", 2],
    ]);
  });

  it("says how long a stretch took", () => {
    const at = (hours: number) => new Date(Date.UTC(2026, 11, 1) + hours * 3_600_000).toISOString();
    expect(between(at(0), at(0.5))).toEqual({ key: "way.minutes", count: 30 });
    expect(between(at(0), at(47))).toEqual({ key: "way.hours", count: 47 });
    expect(between(at(0), at(96))).toEqual({ key: "way.days", count: 4 });
    expect(between(at(1), at(0))).toEqual({ key: "way.minutes", count: 1 });
  });
});
