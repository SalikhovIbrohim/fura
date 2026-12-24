import { describe, expect, it } from "vitest";
import type { Driver, Load, Trip, Truck } from "./api";
import { freeDrivers, freeTrucks, isOpenTrip, loadChange, parseOdometer, parseTripNumber, routeText, toneOf } from "./trips";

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
  };
  const same = { clientId: 1, fromCityId: 10, toCityId: 11, loadDate: "2026-11-24", currency: "USD", amountMinor: "250000" };

  it("reads its route in the language of the screen", () => {
    expect(routeText(load, "ru")).toBe("Ташкент → Москва");
    expect(routeText(load, "uz")).toBe("Toshkent → Moskva");
  });

  it("a correction of the amount, the currency or the day is a correction of the money", () => {
    expect(loadChange(load, { ...same, amountMinor: "230000" })).toBe("money");
    expect(loadChange(load, { ...same, currency: "UZS" })).toBe("money");
    expect(loadChange(load, { ...same, loadDate: "2026-11-25" })).toBe("money");
    expect(loadChange(load, { ...same, amountMinor: "230000", toCityId: 12 })).toBe("money");
  });

  it("a correction of the cities alone is a correction of the route; the same form again is none", () => {
    expect(loadChange(load, { ...same, toCityId: 12 })).toBe("route");
    expect(loadChange(load, { ...same, fromCityId: 11, toCityId: 10 })).toBe("route");
    expect(loadChange(load, same)).toBe("none");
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
