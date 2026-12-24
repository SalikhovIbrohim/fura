import type { FastifyInstance } from "fastify";
import type pg from "pg";
import {
  ID,
  ID_PARAMS,
  LIST_QUERY,
  NAME,
  Refusal,
  activeOnly,
  badRequest,
  change,
  cleanName,
  createBody,
  idOf,
  insertRow,
  notFound,
  patchBody,
  referenceGuards,
  registerList,
  updateRow,
  type Columns,
} from "./reference.js";
import { COUNTRIES, type Country } from "./notes.js";

/** Expense categories (a tree of two levels) and income types. See docs/data-model.md, section 5.2. */

export const PROOFS = ["none", "photo", "photo_or_video"] as const;
export type Proof = (typeof PROOFS)[number];
/** The categories the system finds without reading their names. Of these nobody picks the salary, what the coupons that expired cost what a driver did not bring back and what the tank lacks. */
export type SystemCode = "salary" | "other" | "expired_coupons" | "shortage" | "fuel_shortage";
/** How a driver enters a category (docs/spec.md, section 17): from his own money, by a request to the owner, as a debt to an intermediary. */
export const DRIVER_MODES = ["wallet", "request", "supplier"] as const;
export type DriverMode = (typeof DRIVER_MODES)[number];

/** What the admin sets on a category: who may pick it, what it is tied to, the proof and the extra fields of its form. */
export type CategorySettings = {
  allowDriver: boolean;
  allowOwner: boolean;
  scopeTrip: boolean;
  scopeTruck: boolean;
  scopeCompany: boolean;
  proof: Proof;
  hasFuelFields: boolean;
  hasLoadField: boolean;
  driverMode: DriverMode;
  /** Where it is offered to a driver; empty: everywhere. */
  countries: Country[];
  /** The driver must say what for. */
  noteRequired: boolean;
};

/** A category or a subcategory (`parentId` says of which category). `systemCode` marks those the system itself uses. */
export type Category = CategorySettings & {
  id: number;
  parentId: number | null;
  nameRu: string;
  nameUz: string;
  systemCode: SystemCode | null;
  isActive: boolean;
};

/** A category with its subcategories, as the list shows the tree. */
export type CategoryNode = Category & { subcategories: Category[] };

export type IncomeType = { id: number; nameRu: string; nameUz: string; isActive: boolean };

type CategoryRow = {
  id: string;
  parent_id: string | null;
  name_ru: string;
  name_uz: string;
  allow_driver: boolean;
  allow_owner: boolean;
  scope_trip: boolean;
  scope_truck: boolean;
  scope_company: boolean;
  proof: Proof;
  has_fuel_fields: boolean;
  has_load_field: boolean;
  driver_mode: DriverMode;
  countries: Country[];
  note_required: boolean;
  system_code: SystemCode | null;
  is_active: boolean;
};

const CATEGORY_COLUMNS =
  "id, parent_id, name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck, scope_company, proof, has_fuel_fields, has_load_field, driver_mode, countries, note_required, system_code, is_active";

function settingsOf(row: CategoryRow): CategorySettings {
  return {
    allowDriver: row.allow_driver,
    allowOwner: row.allow_owner,
    scopeTrip: row.scope_trip,
    scopeTruck: row.scope_truck,
    scopeCompany: row.scope_company,
    proof: row.proof,
    hasFuelFields: row.has_fuel_fields,
    hasLoadField: row.has_load_field,
    driverMode: row.driver_mode,
    countries: row.countries,
    noteRequired: row.note_required,
  };
}

function toCategory(row: CategoryRow): Category {
  return {
    id: idOf(row.id),
    parentId: row.parent_id === null ? null : idOf(row.parent_id),
    nameRu: row.name_ru,
    nameUz: row.name_uz,
    ...settingsOf(row),
    systemCode: row.system_code,
    isActive: row.is_active,
  };
}

function settingsColumns(settings: CategorySettings): Columns {
  return {
    allow_driver: settings.allowDriver,
    allow_owner: settings.allowOwner,
    scope_trip: settings.scopeTrip,
    scope_truck: settings.scopeTruck,
    scope_company: settings.scopeCompany,
    proof: settings.proof,
    has_fuel_fields: settings.hasFuelFields,
    has_load_field: settings.hasLoadField,
    driver_mode: settings.driverMode,
    // In the order of the list, each once: the same choice is the same row.
    countries: COUNTRIES.filter((country) => settings.countries.includes(country)),
    note_required: settings.noteRequired,
  };
}

/** What a new category starts with when the request does not say: a driver's and an owner's expense of a trip, no proof. */
const DEFAULT_SETTINGS: CategorySettings = {
  allowDriver: true,
  allowOwner: true,
  scopeTrip: true,
  scopeTruck: false,
  scopeCompany: false,
  proof: "none",
  hasFuelFields: false,
  hasLoadField: false,
  driverMode: "wallet",
  countries: [],
  noteRequired: false,
};

const SETTING_NAMES = Object.keys(DEFAULT_SETTINGS) as Array<keyof CategorySettings>;

/** The settings with those of `body` that are given laid over them. */
function withSettings(base: CategorySettings, body: Partial<CategorySettings>): CategorySettings {
  const given = Object.fromEntries(SETTING_NAMES.filter((name) => body[name] !== undefined).map((name) => [name, body[name]]));
  return { ...base, ...given };
}

/**
 * The rules of section 5.2 the database also holds: a category is tied to something, and somebody may pick it
 * (nobody picks the salary: the system writes it). Said here first, so the answer is "bad_request" with no error
 * of the database behind it.
 */
function checkSettings(settings: CategorySettings, systemCode: SystemCode | null): void {
  if (!settings.scopeTrip && !settings.scopeTruck && !settings.scopeCompany) throw badRequest();
  if (!settings.allowDriver && !settings.allowOwner && systemCode !== "salary" && systemCode !== "expired_coupons" && systemCode !== "shortage" && systemCode !== "fuel_shortage") throw badRequest();
}

/**
 * The tree: categories in the order of the starting set (new ones after it, the two system ones last), each with
 * its subcategories. A subcategory whose category is not among the rows is left out with it.
 */
export function toTree(rows: CategoryRow[]): CategoryNode[] {
  const nodes = new Map<string, CategoryNode>();
  for (const row of rows) {
    if (row.parent_id === null) nodes.set(row.id, { ...toCategory(row), subcategories: [] });
  }
  for (const row of rows) {
    if (row.parent_id !== null) nodes.get(row.parent_id)?.subcategories.push(toCategory(row));
  }
  return [...nodes.values()];
}

const BOOLEAN = { type: "boolean" } as const;
const SETTINGS_PROPERTIES = {
  allowDriver: BOOLEAN,
  allowOwner: BOOLEAN,
  scopeTrip: BOOLEAN,
  scopeTruck: BOOLEAN,
  scopeCompany: BOOLEAN,
  proof: { type: "string", enum: PROOFS },
  hasFuelFields: BOOLEAN,
  hasLoadField: BOOLEAN,
  driverMode: { type: "string", enum: DRIVER_MODES },
  countries: { type: "array", items: { type: "string", enum: COUNTRIES }, maxItems: COUNTRIES.length },
  noteRequired: BOOLEAN,
} as const;

const CATEGORY_PROPERTIES = { nameRu: NAME, nameUz: NAME, ...SETTINGS_PROPERTIES };

const CATEGORY_CREATE_BODY = createBody(
  { ...CATEGORY_PROPERTIES, parentId: { anyOf: [ID, { type: "null" }] } },
  ["nameRu", "nameUz"],
);
// No parentId: the place of a row in the tree never changes.
const CATEGORY_PATCH_BODY = patchBody(CATEGORY_PROPERTIES);

type CategoryBody = Partial<CategorySettings> & { nameRu?: string; nameUz?: string; parentId?: number | null; isActive?: boolean };
type IncomeTypeBody = { nameRu?: string; nameUz?: string; isActive?: boolean };

/** What the database refuses on its own, should a request get past the checks of the code. */
const CATEGORY_CONSTRAINTS: Record<string, Refusal> = {
  expense_categories_two_levels: new Refusal(409, "too_deep"),
  expense_categories_system_parent: new Refusal(409, "system_parent"),
  expense_categories_system_active_check: new Refusal(409, "system_category"),
  expense_categories_scope_check: badRequest(),
  expense_categories_allow_check: badRequest(),
  expense_categories_parent_fkey: notFound(),
};

export async function registerCategories(app: FastifyInstance, options: { pool: pg.Pool }) {
  const { pool } = options;
  const { readers, writers } = referenceGuards(app);

  app.get("/api/expense-categories", { ...readers, schema: { querystring: LIST_QUERY } }, async (request) => {
    const result = await pool.query<CategoryRow>(
      `SELECT ${CATEGORY_COLUMNS}
         FROM expense_categories
        WHERE company_id = $1${activeOnly(request) ? " AND is_active" : ""}
        ORDER BY (system_code IS NOT NULL), id`,
      [request.auth!.company.id],
    );
    return { categories: toTree(result.rows) };
  });

  const one = async (client: pg.PoolClient, companyId: string, id: string, lock = ""): Promise<CategoryRow | undefined> =>
    (await client.query<CategoryRow>(`SELECT ${CATEGORY_COLUMNS} FROM expense_categories WHERE company_id = $1 AND id = $2 ${lock}`, [companyId, id])).rows[0];

  app.post<{ Body: CategoryBody }>("/api/expense-categories", { ...writers, schema: { body: CATEGORY_CREATE_BODY } }, async (request, reply) => {
    const auth = request.auth!;
    const { nameRu, nameUz, parentId, ...settings } = request.body;
    const category = await change(
      pool,
      request,
      reply,
      async (client) => {
        let base = DEFAULT_SETTINGS;
        if (parentId != null) {
          // Locked, as the trigger of the table locks it: the parent is the same row when this one is written.
          const parent = await one(client, auth.company.id, String(parentId), "FOR SHARE");
          // A category of another company is, from here, no category at all.
          if (!parent) throw notFound();
          if (parent.parent_id !== null) throw new Refusal(409, "too_deep");
          // The system writes to its categories themselves (the salary, "other"): they stay without subcategories.
          if (parent.system_code !== null) throw new Refusal(409, "system_parent");
          // A subcategory starts as its category is set, unless the request says otherwise.
          base = settingsOf(parent);
        }
        const merged = withSettings(base, settings);
        checkSettings(merged, null);
        const id = await insertRow(client, "expense_categories", auth.company.id, auth.user.id, {
          parent_id: parentId ?? null,
          name_ru: cleanName(nameRu!),
          name_uz: cleanName(nameUz!),
          ...settingsColumns(merged),
        });
        return toCategory((await one(client, auth.company.id, id))!);
      },
      CATEGORY_CONSTRAINTS,
    );
    if (reply.sent) return reply;
    return reply.code(201).send({ category });
  });

  app.patch<{ Params: { id: string }; Body: CategoryBody }>(
    "/api/expense-categories/:id",
    { ...writers, schema: { body: CATEGORY_PATCH_BODY, params: ID_PARAMS } },
    async (request, reply) => {
      const auth = request.auth!;
      const { nameRu, nameUz, isActive, ...settings } = request.body;
      const category = await change(
        pool,
        request,
        reply,
        async (client) => {
          // Locked: what is checked here is what is changed.
          const current = await one(client, auth.company.id, request.params.id, "FOR UPDATE");
          if (!current) throw notFound();
          if (isActive === false && current.system_code !== null) throw new Refusal(409, "system_category");
          const merged = withSettings(settingsOf(current), settings);
          checkSettings(merged, current.system_code);
          await updateRow(client, "expense_categories", auth.company.id, request.params.id, {
            ...(nameRu !== undefined && { name_ru: cleanName(nameRu) }),
            ...(nameUz !== undefined && { name_uz: cleanName(nameUz) }),
            ...(isActive !== undefined && { is_active: isActive }),
            ...settingsColumns(merged),
          });
          return toCategory((await one(client, auth.company.id, request.params.id))!);
        },
        CATEGORY_CONSTRAINTS,
      );
      if (reply.sent) return reply;
      return { category };
    },
  );

  const incomeTypeProperties = { nameRu: NAME, nameUz: NAME };
  registerList<{ id: string; name_ru: string; name_uz: string; is_active: boolean }, IncomeType, IncomeTypeBody>(app, pool, {
    path: "/api/income-types",
    plural: "incomeTypes",
    singular: "incomeType",
    table: "income_types",
    select: "SELECT t.id, t.name_ru, t.name_uz, t.is_active FROM income_types t",
    orderBy: "t.is_active DESC, t.id",
    toItem: (row) => ({ id: idOf(row.id), nameRu: row.name_ru, nameUz: row.name_uz, isActive: row.is_active }),
    createBody: createBody(incomeTypeProperties, ["nameRu", "nameUz"]),
    patchBody: patchBody(incomeTypeProperties),
    toColumns: (body) => ({
      ...(body.nameRu !== undefined && { name_ru: cleanName(body.nameRu) }),
      ...(body.nameUz !== undefined && { name_uz: cleanName(body.nameUz) }),
      ...(body.isActive !== undefined && { is_active: body.isActive }),
    }),
  });
}
