import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { lockCompanyMembers } from "./accounts.js";
import { isDay } from "./days.js";
import { DAY } from "./forms.js";
import { ID, MAX_MINOR, NAME, Refusal, badRequest, cleanName, createBody, idOf, minorToNumber, notFound, patchBody, registerList, type Columns } from "./reference.js";

/** The reference lists of the fleet and its people: trucks, drivers, clients, intermediaries, cities. See docs/data-model.md, 5.1 and 5.2. */

export const TRAILER_TYPES = ["tent", "ref"] as const;
export type TrailerType = (typeof TRAILER_TYPES)[number];

/** The most the tanks of one truck may hold, litres. */
export const TANK_MAX_LITERS = 5_000;

/** What the admin may say about a truck; null is "not said yet". The days are the last on which the paper is good. */
type TruckDetails = { make: string | null; year: number | null; normL100km: number | null; fridgeTankLiters: number | null; insuranceUntil: string | null; inspectionUntil: string | null };
export type Truck = { id: number; plate: string; trailerType: TrailerType; tankLiters: number | null } & TruckDetails & { isActive: boolean };
/**
 * A driver's card. `userId` is the member (a Telegram account with the role "driver") who signs in as this driver,
 * with the name the company gives that member; both null while the card has no account.
 */
export type Driver = {
  id: number;
  name: string;
  phone: string | null;
  defaultSalaryMinor: number;
  userId: number | null;
  userName: string | null;
  isActive: boolean;
};
export type Client = { id: number; name: string; phone: string | null; isActive: boolean };
export type Supplier = { id: number; name: string; phone: string | null; isActive: boolean };
export type City = { id: number; nameRu: string; nameUz: string; isActive: boolean };

const PLATE = { type: "string", minLength: 1, maxLength: 20 } as const;
// Digits and what people write between them. Not free text: letters are refused.
const PHONE = { anyOf: [{ type: "string", maxLength: 32, pattern: "^[0-9+() -]*$" }, { type: "null" }] } as const;

/** A phone as it is stored: without the spaces around it, and none at all when nothing was typed. */
const cleanPhone = (value: string | null): string | null => (value === null || value.trim() === "" ? null : value.trim());

type TruckBody = { plate?: string; trailerType?: TrailerType; tankLiters?: number | null; isActive?: boolean } & Partial<TruckDetails>;
type DriverBody = { name?: string; phone?: string | null; defaultSalaryMinor?: number; userId?: number | null; isActive?: boolean };
type ClientBody = { name?: string; phone?: string | null; isActive?: boolean };
type SupplierBody = ClientBody;
type CityBody = { nameRu?: string; nameUz?: string; isActive?: boolean };

/**
 * Before a driver's card is linked to a member: the member is one of this company, their role is "driver", and no
 * other card is theirs already. Under the company's lock for changes to its members, so the role cannot change
 * between this check and the commit (a change of role waits, and then finds the card: see `updateMember`).
 */
async function checkDriverLink(client: pg.PoolClient, companyId: string, columns: Columns, id: string | null): Promise<void> {
  const userId = columns.user_id;
  if (userId === undefined || userId === null) return;
  await lockCompanyMembers(client, companyId);
  const member = await client.query<{ role: string }>("SELECT role FROM memberships WHERE company_id = $1 AND user_id = $2", [companyId, userId]);
  // A member of another company is, from here, no member at all.
  if (member.rowCount !== 1) throw notFound();
  if (member.rows[0]!.role !== "driver") throw new Refusal(409, "not_a_driver");
  const other = await client.query("SELECT 1 FROM drivers WHERE company_id = $1 AND user_id = $2 AND id IS DISTINCT FROM $3", [companyId, userId, id]);
  if (other.rowCount !== 0) throw new Refusal(409, "already_linked");
}

export async function registerFleet(app: FastifyInstance, options: { pool: pg.Pool }) {
  const { pool } = options;

  const orNull = (schema: object) => ({ anyOf: [schema, { type: "null" }] });
  /** A day the calendar has. */
  const day = (value: string | null): string | null => {
    if (value !== null && !isDay(value)) throw badRequest();
    return value;
  };
  const truckProperties = { plate: PLATE, trailerType: { type: "string", enum: TRAILER_TYPES }, tankLiters: { anyOf: [{ type: "integer", minimum: 1, maximum: TANK_MAX_LITERS }, { type: "null" }] },
    make: orNull({ type: "string", maxLength: 40 }),
    year: orNull({ type: "integer", minimum: 1980, maximum: 2100 }),
    normL100km: orNull({ type: "integer", minimum: 1, maximum: 200 }),
    fridgeTankLiters: orNull({ type: "integer", minimum: 1, maximum: 1000 }),
    insuranceUntil: orNull(DAY),
    inspectionUntil: orNull(DAY),
  };
  registerList<{ id: string; plate: string; trailer_type: TrailerType; tank_liters: number | null; more: Record<string, string | number | null>; is_active: boolean }, Truck, TruckBody>(app, pool, {
    path: "/api/trucks",
    plural: "trucks",
    singular: "truck",
    table: "trucks",
    select: "SELECT t.id, t.plate, t.trailer_type, (to_jsonb(t) ->> 'tank_liters')::int AS tank_liters, to_jsonb(t) AS more, t.is_active FROM trucks t",
    orderBy: "t.is_active DESC, upper(t.plate), t.id",
    toItem: (row) => ({
      id: idOf(row.id),
      plate: row.plate,
      trailerType: row.trailer_type,
      tankLiters: row.tank_liters,
      // Read out of the row as it is: a database that is being updated may not have the columns yet.
      make: (row.more.make as string | undefined) ?? null,
      year: (row.more.year as number | undefined) ?? null,
      normL100km: (row.more.norm_l_100km as number | undefined) ?? null,
      fridgeTankLiters: (row.more.fridge_tank_liters as number | undefined) ?? null,
      insuranceUntil: (row.more.insurance_until as string | undefined) ?? null,
      inspectionUntil: (row.more.inspection_until as string | undefined) ?? null,
      isActive: row.is_active,
    }),
    createBody: createBody(truckProperties, ["plate", "trailerType"]),
    patchBody: patchBody(truckProperties),
    toColumns: (body) => ({
      ...(body.plate !== undefined && { plate: cleanName(body.plate) }),
      ...(body.trailerType !== undefined && { trailer_type: body.trailerType }),
      ...(body.tankLiters !== undefined && { tank_liters: body.tankLiters }),
      ...(body.make !== undefined && { make: body.make === null || body.make.trim() === "" ? null : cleanName(body.make) }),
      ...(body.year !== undefined && { year: body.year }),
      ...(body.normL100km !== undefined && { norm_l_100km: body.normL100km }),
      ...(body.fridgeTankLiters !== undefined && { fridge_tank_liters: body.fridgeTankLiters }),
      ...(body.insuranceUntil !== undefined && { insurance_until: day(body.insuranceUntil) }),
      ...(body.inspectionUntil !== undefined && { inspection_until: day(body.inspectionUntil) }),
      ...(body.isActive !== undefined && { is_active: body.isActive }),
    }),
    // The same plate again, whatever the case of its letters and the spaces in it.
    constraints: { trucks_plate_key: new Refusal(409, "duplicate") },
  });

  const driverProperties = {
    name: NAME,
    phone: PHONE,
    // US cents.
    defaultSalaryMinor: { type: "integer", minimum: 0, maximum: MAX_MINOR },
    userId: { anyOf: [ID, { type: "null" }] },
  };
  type DriverRow = {
    id: string;
    name: string;
    phone: string | null;
    default_salary_minor: string;
    user_id: string | null;
    user_name: string | null;
    is_active: boolean;
  };
  registerList<DriverRow, Driver, DriverBody>(app, pool, {
    path: "/api/drivers",
    plural: "drivers",
    singular: "driver",
    table: "drivers",
    select: `SELECT t.id, t.name, t.phone, t.default_salary_minor, t.user_id, m.name AS user_name, t.is_active
               FROM drivers t LEFT JOIN memberships m ON m.company_id = t.company_id AND m.user_id = t.user_id`,
    orderBy: "t.is_active DESC, lower(t.name), t.id",
    toItem: (row) => ({
      id: idOf(row.id),
      name: row.name,
      phone: row.phone,
      defaultSalaryMinor: minorToNumber(row.default_salary_minor),
      userId: row.user_id === null ? null : idOf(row.user_id),
      userName: row.user_name,
      isActive: row.is_active,
    }),
    createBody: createBody(driverProperties, ["name"]),
    patchBody: patchBody(driverProperties),
    toColumns: (body) => ({
      ...(body.name !== undefined && { name: cleanName(body.name) }),
      ...(body.phone !== undefined && { phone: cleanPhone(body.phone) }),
      ...(body.defaultSalaryMinor !== undefined && { default_salary_minor: body.defaultSalaryMinor }),
      ...(body.userId !== undefined && { user_id: body.userId }),
      ...(body.isActive !== undefined && { is_active: body.isActive }),
    }),
    before: checkDriverLink,
    // What the check above found free, the database keeps free.
    constraints: { drivers_member_key: new Refusal(409, "already_linked"), drivers_member_fkey: notFound() },
  });

  const clientProperties = { name: NAME, phone: PHONE };
  registerList<{ id: string; name: string; phone: string | null; is_active: boolean }, Client, ClientBody>(app, pool, {
    path: "/api/clients",
    plural: "clients",
    singular: "client",
    table: "clients",
    select: "SELECT t.id, t.name, t.phone, t.is_active FROM clients t",
    orderBy: "t.is_active DESC, lower(t.name), t.id",
    toItem: (row) => ({ id: idOf(row.id), name: row.name, phone: row.phone, isActive: row.is_active }),
    createBody: createBody(clientProperties, ["name"]),
    patchBody: patchBody(clientProperties),
    toColumns: (body) => ({
      ...(body.name !== undefined && { name: cleanName(body.name) }),
      ...(body.phone !== undefined && { phone: cleanPhone(body.phone) }),
      ...(body.isActive !== undefined && { is_active: body.isActive }),
    }),
  });

  // The intermediaries who pay for a driver on the way and are paid by the owner later (docs/spec.md, section 17).
  registerList<{ id: string; name: string; phone: string | null; is_active: boolean }, Supplier, SupplierBody>(app, pool, {
    path: "/api/suppliers",
    plural: "suppliers",
    singular: "supplier",
    table: "suppliers",
    select: "SELECT t.id, t.name, t.phone, t.is_active FROM suppliers t",
    orderBy: "t.is_active DESC, lower(t.name), t.id",
    toItem: (row) => ({ id: idOf(row.id), name: row.name, phone: row.phone, isActive: row.is_active }),
    createBody: createBody(clientProperties, ["name"]),
    patchBody: patchBody(clientProperties),
    toColumns: (body) => ({
      ...(body.name !== undefined && { name: cleanName(body.name) }),
      ...(body.phone !== undefined && { phone: cleanPhone(body.phone) }),
      ...(body.isActive !== undefined && { is_active: body.isActive }),
    }),
  });

  const cityProperties = { nameRu: NAME, nameUz: NAME };
  registerList<{ id: string; name_ru: string; name_uz: string; is_active: boolean }, City, CityBody>(app, pool, {
    path: "/api/cities",
    plural: "cities",
    singular: "city",
    table: "cities",
    select: "SELECT t.id, t.name_ru, t.name_uz, t.is_active FROM cities t",
    orderBy: "t.is_active DESC, lower(t.name_ru), t.id",
    toItem: (row) => ({ id: idOf(row.id), nameRu: row.name_ru, nameUz: row.name_uz, isActive: row.is_active }),
    createBody: createBody(cityProperties, ["nameRu", "nameUz"]),
    patchBody: patchBody(cityProperties),
    toColumns: (body) => ({
      ...(body.nameRu !== undefined && { name_ru: cleanName(body.nameRu) }),
      ...(body.nameUz !== undefined && { name_uz: cleanName(body.nameUz) }),
      ...(body.isActive !== undefined && { is_active: body.isActive }),
    }),
  });
}
