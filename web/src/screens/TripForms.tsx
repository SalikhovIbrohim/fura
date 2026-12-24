import { useState, type FormEvent, type ReactNode } from "react";
import { changeTrip, closeTrip, correctTripSalary, driversApi, fetchTrips, startTrip, trucksApi, type Trip, type TripDetail, type TripInput } from "@/api";
import { dayProblem, formatAmount, newId } from "@/cash";
import { endReading } from "@/closing";
import { alertVariants } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import type { TextKey } from "@/i18n";
import { useT } from "@/i18n-context";
import { centsToDollars, dollarsToCents } from "@/money";
import { changesOf } from "@/reference";
import { useSession } from "@/session";
import { freeDrivers, freeTrucks, parseOdometer, parseTripNumber } from "@/trips";
import { Field, FormFrame, useLoaded, useSubmit } from "./reference/parts";

/**
 * The forms of a trip that are needed once in a while (behind the three dots of its page): what was said wrong at the
 * start, the departure and the closing for a driver who cannot, the salary after the confirmation.
 */

/** The trips on the road: their trucks and drivers are busy. */
const fetchInTransit = (): Promise<Trip[]> => fetchTrips({ status: ["in_transit"], limit: 200 }).then((answer) => answer.trips);

function Notice({ children }: { children: ReactNode }) {
  return <p className="text-sm font-normal text-muted-foreground">{children}</p>;
}

/** The first of the lists that did not load, as the text to show; null when all of them did (or are still loading). */
const failed = (...lists: unknown[]): TextKey | null => (lists.find((list) => typeof list === "string") as TextKey | undefined) ?? null;

type Fields = Required<Omit<TripInput, "odometerEndKm" | "salaryMinor">>;

/**
 * Corrects a trip: the truck and the driver (those in use that are not on the road), the odometer, the number. One that
 * has started keeps its truck and its driver. The salary is said at the confirmation.
 */
export function TripForm({ editing, onDone }: { editing: Trip; onDone: () => void }) {
  const t = useT();
  const { me } = useSession();
  const state = useSubmit();
  const [trucks] = useLoaded(trucksApi.fetch);
  const [drivers] = useLoaded(driversApi.fetch);
  const [inTransit] = useLoaded(fetchInTransit);
  const [truckId, setTruckId] = useState(String(editing.truck.id));
  const [driverId, setDriverId] = useState(String(editing.driver.id));
  const [odometer, setOdometer] = useState(editing.odometerStartKm === null ? "" : String(editing.odometerStartKm));
  const [number, setNumber] = useState(String(editing.number));
  // The reading the trip was closed with is the admin's to correct, while the trip waits to be confirmed.
  const endShown = editing.status === "closed_by_driver" && me.role === "admin";
  const [odometerEnd, setOdometerEnd] = useState(editing.odometerEndKm === null ? "" : String(editing.odometerEndKm));

  const crewFixed = editing.status !== "created";
  const ready = Array.isArray(trucks) && Array.isArray(drivers) && Array.isArray(inTransit);
  // A trip that is not on the road takes a truck and a driver that are free now; what it has already stays offered.
  const busy = Array.isArray(inTransit) ? inTransit.filter((trip) => trip.id !== editing.id) : [];
  const truckOptions = (crewFixed ? [editing.truck] : freeTrucks(Array.isArray(trucks) ? trucks : [], busy, editing.truck.id)).map((truck) => ({ value: String(truck.id), label: truck.plate }));
  const driverList = Array.isArray(drivers) ? drivers : [];
  const driverOptions = (crewFixed ? [editing.driver] : freeDrivers(driverList, busy, editing.driver.id)).map((driver) => ({ value: String(driver.id), label: driver.name }));

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (truckId === "") return "trips.badTruck";
      if (driverId === "") return "trips.badDriver";
      const km = parseOdometer(odometer);
      if (km === false) return "trips.badOdometer";
      const tripNumber = parseTripNumber(number);
      if (tripNumber === false) return "trips.badNumber";
      // A number, but above the largest a trip may have: the limit is what the person is told.
      if (tripNumber === "limit") return "trips.numberLimit";
      const input: Fields = { truckId: Number(truckId), driverId: Number(driverId), number: tripNumber, odometerStartKm: km };
      // Only what was changed is sent: a trip on the road is not asked to change its truck to the one it has.
      const before: Fields = { truckId: editing.truck.id, driverId: editing.driver.id, number: editing.number, odometerStartKm: editing.odometerStartKm };
      const changed: Partial<TripInput> = changesOf(before, input) ?? {};
      if (endShown) {
        const end = endReading(odometerEnd, km);
        if (typeof end !== "number") return "trips.badOdometerEnd";
        if (end !== editing.odometerEndKm) changed.odometerEndKm = end;
      }
      return Object.keys(changed).length === 0 ? Promise.resolve(onDone()) : changeTrip(editing.id, changed).then(() => onDone());
    });

  const problem = failed(trucks, drivers, inTransit);
  return (
    <FormFrame title={t("trips.edit")} submitLabel={t("common.save")} state={state} onSubmit={submit}>
      <Field label={t("trips.field.truck")}>
        <Select name="truckId" aria-label={t("trips.field.truck")} value={truckId} onChange={setTruckId} options={truckOptions} disabled={!ready || crewFixed} />
        {ready && truckOptions.length === 0 && <Notice>{t("trips.noTrucks")}</Notice>}
      </Field>
      <Field label={t("trips.field.driver")}>
        <Select name="driverId" aria-label={t("trips.field.driver")} value={driverId} onChange={setDriverId} options={driverOptions} disabled={!ready || crewFixed} />
        {ready && driverOptions.length === 0 && <Notice>{t("trips.noDrivers")}</Notice>}
      </Field>
      {problem && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(problem)}
        </p>
      )}
      <Label>
        {t("trips.field.odometer")}
        <Input name="odometer" type="text" inputMode="numeric" autoComplete="off" maxLength={12} value={odometer} onChange={(event) => setOdometer(event.target.value)} />
        <span className="text-sm font-normal text-muted-foreground">{t("trips.field.odometerHint")}</span>
      </Label>
      {endShown && (
        <Label>
          {t("trips.field.odometerEnd")}
          <Input name="odometerEnd" type="text" inputMode="numeric" autoComplete="off" maxLength={12} required value={odometerEnd} onChange={(event) => setOdometerEnd(event.target.value)} />
        </Label>
      )}
      <Label>
        {t("trips.field.number")}
        <Input name="number" type="text" inputMode="numeric" autoComplete="off" maxLength={9} required value={number} onChange={(event) => setNumber(event.target.value)} />
      </Label>
    </FormFrame>
  );
}

/** Closes a trip for its driver: the odometer at its end, not below the one at its start (which must be there first). */
export function CloseForm({ detail, onDone }: { detail: TripDetail; onDone: () => void }) {
  const t = useT();
  const state = useSubmit();
  const [reading, setReading] = useState("");
  const start = detail.trip.odometerStartKm;

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (start === null) return "trips.close.needStart";
      const km = endReading(reading, start);
      if (typeof km !== "number") return "trips.badOdometerEnd";
      return closeTrip(detail.trip.id, km).then(onDone);
    });

  return (
    <FormFrame title={t("trips.close.title")} lead={t("trips.close.lead")} submitLabel={t("trips.close.submit")} state={state} onSubmit={submit}>
      <p className="glass-card grid gap-0.5 rounded-[18px] px-4 py-3">
        <span className="font-semibold">{t("trips.title", { number: detail.trip.number })}</span>
        <span className="text-muted-foreground [overflow-wrap:anywhere]">
          {detail.trip.truck.plate} · {detail.trip.driver.name}
        </span>
      </p>
      {start === null ? (
        <p className={alertVariants({ variant: "warning" })} role="status">
          {t("trips.close.needStart")}
        </p>
      ) : (
        <Label>
          {t("trips.field.odometerEnd")}
          <Input name="odometerEnd" type="text" inputMode="numeric" autoComplete="off" enterKeyHint="done" maxLength={12} required value={reading} onChange={(event) => setReading(event.target.value)} />
          <span className="text-sm font-normal text-muted-foreground">{t("trips.field.odometerEndHint", { value: formatAmount(String(start), 0) })}</span>
        </Label>
      )}
    </FormFrame>
  );
}

/** The admin corrects the salary of a confirmed trip. The id of the new accrual is made once: sent twice, corrected once. */
export function SalaryForm({ trip, onDone }: { trip: Trip; onDone: () => void }) {
  const t = useT();
  const state = useSubmit();
  const [documentId] = useState(newId);
  const [salary, setSalary] = useState(centsToDollars(Number(trip.salaryMinor)));

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      const cents = dollarsToCents(salary);
      if (cents === null) return "trips.badSalary";
      // Nothing was changed: nothing is sent.
      if (String(cents) === trip.salaryMinor) return Promise.resolve(onDone());
      return correctTripSalary(trip.id, { salaryMinor: String(cents), documentId }).then(onDone);
    });

  return (
    <FormFrame title={t("trips.salary.edit.title")} lead={t("trips.salary.edit.lead")} submitLabel={t("common.save")} state={state} onSubmit={submit}>
      <p className="glass-card grid gap-0.5 rounded-[18px] px-4 py-3">
        <span className="font-semibold">{t("trips.title", { number: trip.number })}</span>
        <span className="text-muted-foreground [overflow-wrap:anywhere]">
          {trip.truck.plate} · {trip.driver.name}
        </span>
      </p>
      <Label>
        {t("trips.field.salary")}
        <Input name="salary" type="text" inputMode="decimal" autoComplete="off" enterKeyHint="done" placeholder="0" maxLength={16} required value={salary} onChange={(event) => setSalary(event.target.value)} />
      </Label>
    </FormFrame>
  );
}

/** Sends the trip on its way: the day it left (today unless said) and, when it is known, the odometer. */
export function StartForm({ detail, onDone }: { detail: TripDetail; onDone: () => void }) {
  const t = useT();
  const state = useSubmit();
  const [startedOn, setStartedOn] = useState(detail.today);
  const [odometer, setOdometer] = useState(detail.trip.odometerStartKm === null ? "" : String(detail.trip.odometerStartKm));

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (dayProblem(startedOn, detail.today, null) !== null) return "trips.badStartDate";
      const km = parseOdometer(odometer);
      if (km === false) return "trips.badOdometer";
      return startTrip(detail.trip.id, km === null ? { startedOn } : { startedOn, odometerStartKm: km }).then(onDone);
    });

  return (
    <FormFrame title={t("trips.start.title")} lead={t("trips.start.lead")} submitLabel={t("trips.start.submit")} state={state} onSubmit={submit}>
      <p className="glass-card grid gap-0.5 rounded-[18px] px-4 py-3">
        <span className="font-semibold">{t("trips.title", { number: detail.trip.number })}</span>
        <span className="text-muted-foreground [overflow-wrap:anywhere]">
          {detail.trip.truck.plate} · {detail.trip.driver.name}
        </span>
      </p>
      <Label>
        {t("trips.start.date")}
        <Input type="date" name="startedOn" required value={startedOn} max={detail.today} onChange={(event) => setStartedOn(event.target.value)} />
      </Label>
      <Label>
        {t("trips.field.odometer")}
        <Input name="odometer" type="text" inputMode="numeric" autoComplete="off" maxLength={12} value={odometer} onChange={(event) => setOdometer(event.target.value)} />
        <span className="text-sm font-normal text-muted-foreground">{t("trips.field.odometerHint")}</span>
      </Label>
    </FormFrame>
  );
}

