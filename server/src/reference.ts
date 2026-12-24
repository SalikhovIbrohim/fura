import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "./accounts.js";
import { withTransaction } from "./db.js";
import { cleanName as nameOf } from "./names.js";

/**
 * What the reference lists (trucks, drivers, clients, cities, expense categories, income types) have in common: who
 * may read and who may write, how a row is added and changed inside the session's company, and how a refusal
 * becomes an answer. Nothing here deletes: a row that is not used any more is switched off with `is_active`.
 */

/** The longest name of a reference item. */
export const REFERENCE_NAME_MAX_LENGTH = 100;

/** A name of a reference item, the only text a person types. Blank is refused by `cleanName`. */
export const NAME = { type: "string", minLength: 1, maxLength: REFERENCE_NAME_MAX_LENGTH } as const;

/**
 * An id of a row in the body of a request (the member a card is linked to, the category a subcategory hangs on). An
 * integer a JSON number carries exactly: one beyond that is not an id of anything, and PostgreSQL would not even take
 * it as a bigint.
 */
export const ID = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } as const;

export const ID_PARAMS = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", pattern: "^[1-9][0-9]{0,15}$" } },
} as const;

/** `?active=1`: only the rows that are switched on (the lists people pick from). Without it, or with 0: all rows. */
export const LIST_QUERY = {
  type: "object",
  properties: { active: { type: "string", enum: ["0", "1"] } },
} as const;

/** The body of a POST: the properties, those of them that must be there, and nothing else. */
export const createBody = (properties: object, required: string[]) => ({ type: "object", required, additionalProperties: false, properties });

/** The body of a PATCH: any of the properties and `isActive`, at least one, and nothing else. */
export const patchBody = (properties: object) => ({
  type: "object",
  minProperties: 1,
  additionalProperties: false,
  properties: { ...properties, isActive: { type: "boolean" } },
});

export type ListQuery = { active?: "0" | "1" };

export const activeOnly = (request: FastifyRequest): boolean => (request.query as ListQuery).active === "1";

/** An answer that is not the row asked for: the status and the machine code of the error. */
export class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    /** More of the answer, beside the code: machine words and figures, never a text for a person. */
    readonly details: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

/**
 * "Is that right?": what a driver typed is possible and unusual (a litre at ten dollars, an odometer 8 000 km on). The
 * first press is refused with 409 `check` and the list of what to look at; the form shows it and sends the same request
 * with `checked: true`. Nothing to look at, or looked at already: the request goes on.
 */
export function askToCheck(checks: ReadonlyArray<string | false | null | undefined>, checked: boolean | undefined): void {
  const open = checks.filter((item): item is string => typeof item === "string");
  if (open.length > 0 && checked !== true) throw new Refusal(409, "check", { checks: open });
}

/** The value is not acceptable (a blank name, say): the request is a bad one. */
export const badRequest = () => new Refusal(400, "bad_request");
/** A row of another company is, from here, no row at all. */
export const notFound = () => new Refusal(404, "not_found");

/**
 * A name as it is stored (see `cleanName` in names.ts, the one rule for every name a person types). One that is no
 * name, blank to the eye or with the NUL character in it, is a bad request.
 */
export function cleanName(value: string): string {
  const name = nameOf(value);
  if (name === null) throw badRequest();
  return name;
}

/** An id of a reference row as the API shows it: a small sequence number. */
export const idOf = (value: string): number => Number(value);

/**
 * An amount of money in minor units as a JSON number. The API takes none above `MAX_MINOR`, so what it stored
 * always fits; a larger one (written past the API) is refused here instead of being rounded silently.
 */
export function minorToNumber(value: string): number {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount)) throw new Error(`An amount of ${value} minor units does not fit a JSON number`);
  return amount;
}

/** The largest amount the reference lists take: a hundred million dollars in cents. */
export const MAX_MINOR = 10_000_000_000;

type RouteGuards = {
  /** onRequest hooks of a route that reads a list: the admin and the owner (the owner picks from these lists). */
  readers: { onRequest: Array<(request: FastifyRequest, reply: FastifyReply) => Promise<void>> };
  /** onRequest hooks of a route that changes a list: the admin alone. */
  writers: { onRequest: Array<(request: FastifyRequest, reply: FastifyReply) => Promise<void>> };
};

const READER_ROLES: readonly Role[] = ["admin", "owner"];

export function referenceGuards(app: FastifyInstance): RouteGuards {
  const requireReader = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !READER_ROLES.includes(request.auth.role)) {
      return reply.code(403).send({ error: "forbidden" });
    }
  };
  return {
    readers: { onRequest: [app.authenticate, requireReader] },
    writers: { onRequest: [app.authenticate, app.requireAdmin] },
  };
}

/** Column values of a row, by column name. The names are written in the code, never taken from a request. */
export type Columns = Record<string, unknown>;

/** Adds a row to a reference table of the company, made by `createdBy`. Returns its id. */
export async function insertRow(
  client: pg.PoolClient,
  table: string,
  companyId: string,
  createdBy: string,
  columns: Columns,
): Promise<string> {
  const names = Object.keys(columns);
  const result = await client.query<{ id: string }>(
    `INSERT INTO ${table} (company_id, created_by${names.map((name) => `, ${name}`).join("")})
     VALUES ($1, $2${names.map((_name, index) => `, $${index + 3}`).join("")})
     RETURNING id`,
    [companyId, createdBy, ...Object.values(columns)],
  );
  return result.rows[0]!.id;
}

/** Changes the named columns of one row of the company; a row of another company is not touched. */
export async function updateRow(client: pg.PoolClient, table: string, companyId: string, id: string, columns: Columns): Promise<void> {
  const names = Object.keys(columns);
  if (names.length === 0) return;
  await client.query(
    `UPDATE ${table} SET ${names.map((name, index) => `${name} = $${index + 3}`).join(", ")} WHERE company_id = $1 AND id = $2`,
    [companyId, id, ...Object.values(columns)],
  );
}

/**
 * What the database refuses to any request that moves money, whatever its route: a desk of the office does not go
 * below zero (migration 0021), and a document of a settlement is cancelled only with it (migration 0027). The checks
 * run when the transaction ends, so they reach the caller from the commit.
 */
const EVERYWHERE: Record<string, Refusal> = { cash_desks_not_enough: new Refusal(409, "not_enough"), settlements_whole: new Refusal(409, "settled") };

/**
 * Runs a change to a reference list as the signed-in admin, in one transaction whose history names them. A
 * `Refusal` thrown inside, and a violation of one of the named database constraints, become the answer
 * `{"error": code}`; the reply is then sent and the caller has nothing to add.
 */
export async function change<Result>(
  pool: pg.Pool,
  request: FastifyRequest,
  reply: FastifyReply,
  work: (client: pg.PoolClient) => Promise<Result>,
  /** Database constraints a request can run into, with the answer for each. */
  constraints: Record<string, Refusal> = {},
): Promise<Result | undefined> {
  try {
    return await withTransaction(pool, request.auth!.user.id, work);
  } catch (error) {
    const constraint = (error as { constraint?: unknown }).constraint;
    const refusal = error instanceof Refusal ? error : typeof constraint === "string" ? (constraints[constraint] ?? EVERYWHERE[constraint]) : undefined;
    if (!refusal) throw error;
    await reply.code(refusal.status).send({ error: refusal.code, ...refusal.details });
    return undefined;
  }
}

/** What describes a plain reference list: a table whose rows are shown, added and changed one by one. */
export type ListSpec<Row extends pg.QueryResultRow, Item, Body> = {
  /** The path of the list: "/api/trucks". */
  path: string;
  /** The names the answers carry the rows under: {"trucks": [...]} and {"truck": {...}}. */
  plural: string;
  singular: string;
  table: string;
  /** "SELECT ... FROM <table> t ...": what an item is made of. The table is called `t`. */
  select: string;
  /** How the list is ordered. */
  orderBy: string;
  toItem: (row: Row) => Item;
  createBody: object;
  patchBody: object;
  /** The column values a body asks for. Throws `badRequest()` for a value that is not acceptable. */
  toColumns: (body: Body) => Columns;
  /** Runs in the transaction before the row is written: what the columns alone cannot say. `id` is null for a new row; `actor` is the admin. */
  before?: (client: pg.PoolClient, companyId: string, columns: Columns, id: string | null, actor: string) => Promise<void>;
  constraints?: Record<string, Refusal>;
};

/**
 * The three routes of a plain reference list: GET (the admin and the owner; all rows, or the active ones with
 * `?active=1`), POST and PATCH /:id (the admin). Every query is bound to the company of the session.
 */
export function registerList<Row extends pg.QueryResultRow, Item, Body extends object>(
  app: FastifyInstance,
  pool: pg.Pool,
  spec: ListSpec<Row, Item, Body>,
) {
  const { readers, writers } = referenceGuards(app);

  const one = async (client: pg.PoolClient, companyId: string, id: string): Promise<Item> => {
    const result = await client.query<Row>(`${spec.select} WHERE t.company_id = $1 AND t.id = $2`, [companyId, id]);
    return spec.toItem(result.rows[0]!);
  };

  app.get(spec.path, { ...readers, schema: { querystring: LIST_QUERY } }, async (request) => {
    const result = await pool.query<Row>(
      `${spec.select} WHERE t.company_id = $1${activeOnly(request) ? " AND t.is_active" : ""} ORDER BY ${spec.orderBy}`,
      [request.auth!.company.id],
    );
    return { [spec.plural]: result.rows.map(spec.toItem) };
  });

  app.post<{ Body: Body }>(spec.path, { ...writers, schema: { body: spec.createBody } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const item = await change(
      pool,
      request,
      reply,
      async (client) => {
        const columns = spec.toColumns(request.body as Body);
        await spec.before?.(client, companyId, columns, null, request.auth!.user.id);
        return one(client, companyId, await insertRow(client, spec.table, companyId, request.auth!.user.id, columns));
      },
      spec.constraints,
    );
    if (reply.sent) return reply;
    return reply.code(201).send({ [spec.singular]: item });
  });

  app.patch<{ Params: { id: string }; Body: Body }>(
    `${spec.path}/:id`,
    { ...writers, schema: { body: spec.patchBody, params: ID_PARAMS } },
    async (request, reply) => {
      const companyId = request.auth!.company.id;
      const { id } = request.params;
      const item = await change(
        pool,
        request,
        reply,
        async (client) => {
          const columns = spec.toColumns(request.body as Body);
          // First whether the row is there at all: a row of another company answers nothing but "not found".
          const found = await client.query(`SELECT 1 FROM ${spec.table} WHERE company_id = $1 AND id = $2`, [companyId, id]);
          if (found.rowCount !== 1) throw notFound();
          await spec.before?.(client, companyId, columns, id, request.auth!.user.id);
          await updateRow(client, spec.table, companyId, id, columns);
          return one(client, companyId, id);
        },
        spec.constraints,
      );
      if (reply.sent) return reply;
      return { [spec.singular]: item };
    },
  );
}
