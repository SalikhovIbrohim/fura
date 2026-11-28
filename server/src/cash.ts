import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "./accounts.js";
import { DAY_PATTERN, businessDay, isDay } from "./days.js";
import {
  JournalError,
  cashBalances,
  documentVersions,
  journalStatus,
  postDocument,
  replaceDocument,
  reverseDocument,
  type Acting,
  type LineInput,
} from "./journal.js";
import { ID, Refusal, badRequest, change, idOf, notFound } from "./reference.js";

/**
 * The cash desk: the money of the owner, one desk with a balance in every currency. What goes through it in this
 * ticket: the opening balance, the owner's contributions and withdrawals, and expenses paid from the desk on a truck
 * or on the company. Each is a document of the journal (journal.ts); the balance is a sum over the journal and is
 * kept nowhere. See docs/spec.md, sections 4 and 11, and docs/data-model.md, 5.4 and 5.5.
 *
 * The owner and the admin read and write; a driver and the office get 403. Amounts travel as decimal strings of
 * minor units ("123456" is 1 234.56): a JSON number would have been through floating point. The ids of documents and
 * expenses are UUIDs the client makes, so a request sent twice is stored once.
 */

/** The kinds of documents the cash desk writes and lists. */
export const CASH_KINDS = ["opening_balance", "owner_contribution", "owner_withdrawal", "cash_expense"] as const;
export type CashKind = (typeof CASH_KINDS)[number];

const CASH_ROLES: readonly Role[] = ["admin", "owner"];

export const UUID_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const UUID = { type: "string", pattern: UUID_PATTERN } as const;
const DAY = { type: "string", pattern: DAY_PATTERN } as const;
const CURRENCY = { type: "string", pattern: "^[A-Z]{3}$" } as const;
/** Minor units, more than zero, eighteen digits at most: it fits a bigint with room to spare, and no JSON number. */
const AMOUNT = { type: "string", pattern: "^[1-9][0-9]{0,17}$" } as const;
const SCOPES = ["truck", "company"] as const;
type Scope = (typeof SCOPES)[number];

const MONEY_PROPERTIES = { id: UUID, docDate: DAY, currency: CURRENCY, amountMinor: AMOUNT } as const;
const MONEY_BODY = { type: "object", required: ["id", "docDate", "currency", "amountMinor"], additionalProperties: false, properties: MONEY_PROPERTIES } as const;
const EXPENSE_PROPERTIES = { ...MONEY_PROPERTIES, categoryId: ID, scope: { type: "string", enum: SCOPES }, truckId: { anyOf: [ID, { type: "null" }] } } as const;
const EXPENSE_REQUIRED = ["id", "docDate", "categoryId", "scope", "currency", "amountMinor"];
const EXPENSE_CREATE_BODY = {
  type: "object",
  required: [...EXPENSE_REQUIRED, "expenseId"],
  additionalProperties: false,
  properties: { ...EXPENSE_PROPERTIES, expenseId: UUID },
} as const;
const EXPENSE_EDIT_BODY = { type: "object", required: EXPENSE_REQUIRED, additionalProperties: false, properties: EXPENSE_PROPERTIES } as const;

const ID_PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;
const EXPENSE_PARAMS = { type: "object", required: ["expenseId"], properties: { expenseId: UUID } } as const;

/** How many operations a page holds unless asked, and at most. */
export const PAGE_SIZE = 50;
export const PAGE_MAX = 200;

const OPERATIONS_QUERY = {
  type: "object",
  additionalProperties: false,
  properties: {
    from: DAY,
    to: DAY,
    limit: { type: "string", pattern: "^[1-9][0-9]{0,2}$" },
    // Where the page before ended: "<day>:<seq>", as `nextBefore` of that page gave it.
    before: { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}:[0-9]{1,18}$" },
    hidden: { type: "string", enum: ["0", "1"] },
  },
} as const;

type MoneyBody = { id: string; docDate: string; currency: string; amountMinor: string };
type ExpenseBody = MoneyBody & { categoryId: number; scope: Scope; truckId?: number | null };
type ExpenseCreateBody = ExpenseBody & { expenseId: string };
type OperationsQuery = { from?: string; to?: string; limit?: string; before?: string; hidden?: "0" | "1" };

type Named = { id: number; nameRu: string; nameUz: string };

/**
 * A document of the cash desk as the API shows it. `amountMinor` and `usdMinor` are what it did to the desk, signed:
 * plus for money in (an opening balance, a contribution), minus for money out (a withdrawal, an expense); the
 * reversal of a document carries the opposite sign. `usdMinor` is the value in US cents at the reference rate of the
 * document. `expenseId` is the expense form whose current document this is (so it can be corrected); `hiddenAt` is
 * filled on a cancelled or corrected document, `replacedBy` on a corrected one; `reverses` on a reversal.
 */
export type CashOperation = {
  id: string;
  seq: string;
  kind: CashKind | "reversal";
  docDate: string;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  expenseId: string | null;
  scope: Scope | null;
  category: (Named & { parent: Named | null }) | null;
  truck: { id: number; plate: string } | null;
  createdBy: string | null;
  createdAt: string;
  hiddenAt: string | null;
  hiddenBy: string | null;
  replacedBy: string | null;
  reverses: { id: string; kind: CashKind } | null;
};

type OperationRow = {
  id: string;
  seq: string;
  kind: CashKind | "reversal";
  doc_date: string;
  currency: string;
  amount_minor: string;
  usd_minor: string;
  expense_id: string | null;
  category_id: string | null;
  name_ru: string | null;
  name_uz: string | null;
  parent_id: string | null;
  parent_name_ru: string | null;
  parent_name_uz: string | null;
  truck_id: string | null;
  plate: string | null;
  created_at: Date;
  created_by_name: string | null;
  hidden_at: Date | null;
  hidden_by_name: string | null;
  replaced_by_document_id: string | null;
  reverses_document_id: string | null;
  reverses_kind: CashKind | null;
};

/**
 * The documents of the cash desk of a company ($1): those of its kinds ($2) that have a line of the cash account,
 * and their reversals. The amounts are those of the cash line; the category and the truck are those of the expense
 * line of the document itself, so an earlier version of a corrected expense shows what it said then.
 */
const OPERATIONS_SQL = `
  SELECT d.id, d.seq, d.kind, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date,
         cash.currency, cash.amount_minor::text AS amount_minor, cash.usd_minor::text AS usd_minor,
         e.id AS expense_id,
         spent.category_id, c.name_ru, c.name_uz, c.parent_id, p.name_ru AS parent_name_ru, p.name_uz AS parent_name_uz,
         spent.truck_id, t.plate,
         d.created_at, author.name AS created_by_name, d.hidden_at, hider.name AS hidden_by_name,
         d.replaced_by_document_id, d.reverses_document_id, target.kind AS reverses_kind
    FROM documents d
    LEFT JOIN documents target ON target.company_id = d.company_id AND target.id = d.reverses_document_id
    JOIN LATERAL (
           SELECT l.currency_code AS currency, sum(l.amount_minor) AS amount_minor, sum(l.usd_minor) AS usd_minor
             FROM entry_lines l
            WHERE l.document_id = d.id AND l.account = 'cash'
            GROUP BY l.currency_code
            ORDER BY l.currency_code
            LIMIT 1
         ) cash ON true
    LEFT JOIN LATERAL (
           SELECT l.category_id, l.truck_id FROM entry_lines l WHERE l.document_id = d.id AND l.account = 'expense' ORDER BY l.id LIMIT 1
         ) spent ON true
    LEFT JOIN expense_categories c ON c.company_id = d.company_id AND c.id = spent.category_id
    LEFT JOIN expense_categories p ON p.company_id = d.company_id AND p.id = c.parent_id
    LEFT JOIN trucks t ON t.company_id = d.company_id AND t.id = spent.truck_id
    LEFT JOIN expenses e ON e.company_id = d.company_id AND e.document_id = d.id
    LEFT JOIN memberships author ON author.company_id = d.company_id AND author.user_id = d.created_by
    LEFT JOIN memberships hider ON hider.company_id = d.company_id AND hider.user_id = d.hidden_by
   WHERE d.company_id = $1 AND (d.kind = ANY($2::text[]) OR (d.kind = 'reversal' AND target.kind = ANY($2::text[])))`;

function toOperation(row: OperationRow): CashOperation {
  const category =
    row.category_id === null
      ? null
      : {
          id: idOf(row.category_id),
          nameRu: row.name_ru!,
          nameUz: row.name_uz!,
          parent: row.parent_id === null ? null : { id: idOf(row.parent_id), nameRu: row.parent_name_ru!, nameUz: row.parent_name_uz! },
        };
  return {
    id: row.id,
    seq: row.seq,
    kind: row.kind,
    docDate: row.doc_date,
    currency: row.currency,
    amountMinor: row.amount_minor,
    usdMinor: row.usd_minor,
    expenseId: row.expense_id,
    scope: category === null ? null : row.truck_id === null ? "company" : "truck",
    category,
    truck: row.truck_id === null ? null : { id: idOf(row.truck_id), plate: row.plate! },
    createdBy: row.created_by_name,
    createdAt: row.created_at.toISOString(),
    hiddenAt: row.hidden_at?.toISOString() ?? null,
    hiddenBy: row.hidden_by_name,
    replacedBy: row.replaced_by_document_id,
    reverses: row.reverses_document_id === null ? null : { id: row.reverses_document_id, kind: row.reverses_kind! },
  };
}

type Queryable = pg.Pool | pg.PoolClient;

/** The documents of the cash desk among those named, in the order of writing. */
async function operationsById(db: Queryable, companyId: string, ids: readonly string[]): Promise<CashOperation[]> {
  if (ids.length === 0) return [];
  const result = await db.query<OperationRow>(`${OPERATIONS_SQL} AND d.id = ANY($3::uuid[]) ORDER BY d.seq`, [companyId, [...CASH_KINDS], [...ids]]);
  return result.rows.map(toOperation);
}

const conflict = (code: string) => new Refusal(409, code);

/** A refusal of the journal as the answer of a route: its own code for a conflict, the plain one for the rest. */
function refusalOf(error: unknown): unknown {
  if (!(error instanceof JournalError)) return error;
  const status = journalStatus(error.code);
  if (status === 409) return conflict(error.code);
  return status === 404 ? notFound() : badRequest();
}

/** What the database refuses on its own, should a request get past the checks of the code (two requests at once). */
const CONSTRAINTS: Record<string, Refusal> = {
  documents_period_closed: conflict("period_closed"),
  documents_reverses_key: conflict("already_hidden"),
  documents_reversal_once: conflict("already_hidden"),
  documents_pkey: conflict("id_conflict"),
  documents_company_id_key: conflict("id_conflict"),
  documents_kind_key: conflict("id_conflict"),
  expenses_pkey: conflict("id_conflict"),
  expenses_company_id_key: conflict("id_conflict"),
  expenses_document_key: conflict("id_conflict"),
  expenses_category_active: conflict("inactive"),
  expenses_category_leaf: conflict("category_not_allowed"),
  expenses_category_salary: conflict("category_not_allowed"),
  expenses_category_fkey: notFound(),
  expenses_truck_fkey: notFound(),
  expenses_currency_fkey: badRequest(),
};

export type CashRoutesOptions = { pool: pg.Pool; now: () => Date; timeZone: string };

/** The cash desk of the signed-in member's company. Every query here is bound to that company and to no other. */
export async function registerCash(app: FastifyInstance, options: CashRoutesOptions) {
  const { pool, now, timeZone } = options;

  const requireCashier = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !CASH_ROLES.includes(request.auth.role)) {
      return reply.code(403).send({ error: "forbidden" });
    }
  };
  const cashiers = { onRequest: [app.authenticate, requireCashier] };

  const acting = (request: FastifyRequest): Acting => ({ companyId: request.auth!.company.id, actor: request.auth!.user.id, at: now(), timeZone });

  /**
   * Runs a change to the cash desk as the signed-in member, in one transaction whose history names them. A refusal
   * (of the journal, of this file, of a named constraint of the database) becomes the answer `{"error": code}` and
   * nothing of the change is kept.
   */
  const act = <Result>(request: FastifyRequest, reply: FastifyReply, work: (client: pg.PoolClient) => Promise<Result>) =>
    change(
      pool,
      request,
      reply,
      async (client) => {
        try {
          return await work(client);
        } catch (error) {
          throw refusalOf(error);
        }
      },
      CONSTRAINTS,
    );

  const documentExists = async (client: pg.PoolClient, id: string): Promise<boolean> => (await client.query("SELECT 1 FROM documents WHERE id = $1", [id])).rowCount === 1;

  const operationOf = async (client: pg.PoolClient, companyId: string, id: string): Promise<CashOperation> => {
    const [operation] = await operationsById(client, companyId, [id]);
    // The id is used by a document that is not one of the cash desk.
    if (!operation) throw conflict("id_conflict");
    return operation;
  };

  /** A currency money may be recorded in: one the company works with now. Locked, so it is the same when the document is written. */
  const requireCurrency = async (client: pg.PoolClient, companyId: string, currency: string): Promise<void> => {
    const found = await client.query<{ is_active: boolean }>("SELECT is_active FROM company_currencies WHERE company_id = $1 AND currency_code = $2 FOR SHARE", [companyId, currency]);
    if (!found.rows[0]) throw badRequest();
    if (!found.rows[0].is_active) throw conflict("inactive");
  };

  /**
   * A category an expense of the cash desk may go to: of this company, in use (and its category too, when it is a
   * subcategory), a leaf, one the owner may pick, tied to what the expense is tied to. Never the salary.
   */
  const requireCategory = async (client: pg.PoolClient, companyId: string, categoryId: number, scope: Scope): Promise<void> => {
    const found = await client.query<{
      is_active: boolean;
      allow_owner: boolean;
      scope_truck: boolean;
      scope_company: boolean;
      system_code: string | null;
      parent_active: boolean | null;
      has_subcategories: boolean;
    }>(
      `SELECT c.is_active, c.allow_owner, c.scope_truck, c.scope_company, c.system_code, p.is_active AS parent_active,
              EXISTS (SELECT 1 FROM expense_categories s WHERE s.company_id = c.company_id AND s.parent_id = c.id AND s.is_active) AS has_subcategories
         FROM expense_categories c
         LEFT JOIN expense_categories p ON p.company_id = c.company_id AND p.id = c.parent_id
        WHERE c.company_id = $1 AND c.id = $2
          FOR SHARE OF c`,
      [companyId, categoryId],
    );
    const category = found.rows[0];
    // A category of another company is, from here, no category at all.
    if (!category) throw notFound();
    if (!category.is_active || category.parent_active === false) throw conflict("inactive");
    const tied = scope === "truck" ? category.scope_truck : category.scope_company;
    if (category.system_code === "salary" || !category.allow_owner || category.has_subcategories || !tied) throw conflict("category_not_allowed");
  };

  const requireTruck = async (client: pg.PoolClient, companyId: string, truckId: number): Promise<void> => {
    const found = await client.query<{ is_active: boolean }>("SELECT is_active FROM trucks WHERE company_id = $1 AND id = $2 FOR SHARE", [companyId, truckId]);
    if (!found.rows[0]) throw notFound();
    if (!found.rows[0].is_active) throw conflict("inactive");
  };

  /** The truck of an expense as the body gives it: there exactly when the expense is tied to a truck. */
  const truckOf = (body: ExpenseBody): number | null => {
    const truckId = body.truckId ?? null;
    if ((body.scope === "truck") !== (truckId !== null)) throw badRequest();
    return truckId;
  };

  /** Dr expense (the category; the truck when it is tied to one) / Cr cash. */
  const expenseLines = (body: ExpenseBody, truckId: number | null): LineInput[] => [
    { account: "expense", currency: body.currency, amountMinor: BigInt(body.amountMinor), categoryId: body.categoryId, truckId },
    { account: "cash", currency: body.currency, amountMinor: -BigInt(body.amountMinor) },
  ];

  // The balance: every currency the company works with, and any other that has ever moved through the desk.
  app.get("/api/cash", cashiers, async (request) => {
    const companyId = request.auth!.company.id;
    const currencies = await pool.query<{ code: string; is_active: boolean }>(
      "SELECT currency_code AS code, is_active FROM company_currencies WHERE company_id = $1 ORDER BY (currency_code = 'USD') DESC, currency_code",
      [companyId],
    );
    const totals = new Map((await cashBalances(pool, companyId)).map((total) => [total.currency, total]));
    const settings = await pool.query<{ closed_through: string | null }>("SELECT to_char(closed_through, 'YYYY-MM-DD') AS closed_through FROM company_settings WHERE company_id = $1", [companyId]);
    let totalUsdMinor = 0n;
    const balances = currencies.rows
      .filter((currency) => currency.is_active || totals.has(currency.code))
      .map((currency) => {
        const total = totals.get(currency.code);
        totalUsdMinor += total?.usdMinor ?? 0n;
        return {
          currency: currency.code,
          amountMinor: (total?.amountMinor ?? 0n).toString(),
          // What the journal carries the balance at, not the balance at today's rate: the two meet at a revaluation.
          usdMinor: (total?.usdMinor ?? 0n).toString(),
          // The desk may go below zero: an expense is recorded before where the money came from. It is shown, not refused.
          negative: (total?.amountMinor ?? 0n) < 0n,
          hasMovements: total !== undefined,
        };
      });
    return {
      // What the forms need: the last day a document may carry, and the day through which the periods are closed.
      today: businessDay(now(), timeZone),
      closedThrough: settings.rows[0]?.closed_through ?? null,
      balances,
      totalUsdMinor: totalUsdMinor.toString(),
    };
  });

  app.get<{ Querystring: OperationsQuery }>("/api/cash/operations", { ...cashiers, schema: { querystring: OPERATIONS_QUERY } }, async (request, reply) => {
    const { from, to, before } = request.query;
    const limit = request.query.limit === undefined ? PAGE_SIZE : Number(request.query.limit);
    const beforeDay = before?.slice(0, 10);
    if ([from, to, beforeDay].some((day) => day !== undefined && !isDay(day)) || limit > PAGE_MAX) return reply.code(400).send({ error: "bad_request" });

    const params: unknown[] = [request.auth!.company.id, [...CASH_KINDS]];
    const bind = (value: unknown): string => `$${params.push(value)}`;
    let where = "";
    // Cancelled and corrected documents, and the reversals that cancelled them, only when asked for.
    if (request.query.hidden !== "1") where += " AND d.hidden_at IS NULL AND d.kind <> 'reversal'";
    if (from !== undefined) where += ` AND d.doc_date >= ${bind(from)}::date`;
    if (to !== undefined) where += ` AND d.doc_date <= ${bind(to)}::date`;
    if (before !== undefined) where += ` AND (d.doc_date, d.seq) < (${bind(beforeDay)}::date, ${bind(before.slice(11))}::bigint)`;
    // One more than the page: whether there is a page after it.
    const result = await pool.query<OperationRow>(`${OPERATIONS_SQL}${where} ORDER BY d.doc_date DESC, d.seq DESC LIMIT ${bind(limit + 1)}`, params);
    const page = result.rows.slice(0, limit).map(toOperation);
    const last = page.at(-1);
    return { operations: page, nextBefore: result.rows.length > limit && last ? `${last.docDate}:${last.seq}` : null };
  });

  /** The opening balance and a contribution bring money in from the owner's capital; a withdrawal takes it back. */
  const money = (path: string, kind: Exclude<CashKind, "cash_expense">, direction: "in" | "out") =>
    app.post<{ Body: MoneyBody }>(path, { ...cashiers, schema: { body: MONEY_BODY } }, async (request, reply) => {
      const { id, docDate, currency } = request.body;
      const companyId = request.auth!.company.id;
      const amount = BigInt(request.body.amountMinor);
      const cash: LineInput = { account: "cash", currency, amountMinor: direction === "in" ? amount : -amount };
      const equity: LineInput = { account: "owner_equity", currency, amountMinor: direction === "in" ? -amount : amount };
      const result = await act(request, reply, async (client) => {
        // A request that is here a second time is answered with what the first one wrote, whatever has changed since.
        if (!(await documentExists(client, id))) await requireCurrency(client, companyId, currency);
        // The debit first.
        const posted = await postDocument(client, { ...acting(request), id, kind, docDate, lines: direction === "in" ? [cash, equity] : [equity, cash] });
        return { created: posted.created, operation: await operationOf(client, companyId, id) };
      });
      if (reply.sent || !result) return reply;
      return reply.code(result.created ? 201 : 200).send({ operation: result.operation });
    });

  money("/api/cash/opening", "opening_balance", "in");
  money("/api/cash/contributions", "owner_contribution", "in");
  money("/api/cash/withdrawals", "owner_withdrawal", "out");

  app.post<{ Body: ExpenseCreateBody }>("/api/cash/expenses", { ...cashiers, schema: { body: EXPENSE_CREATE_BODY } }, async (request, reply) => {
    const body = request.body;
    const companyId = request.auth!.company.id;
    const result = await act(request, reply, async (client) => {
      const truckId = truckOf(body);
      if (!(await documentExists(client, body.id))) {
        await requireCurrency(client, companyId, body.currency);
        await requireCategory(client, companyId, body.categoryId, body.scope);
        if (truckId !== null) await requireTruck(client, companyId, truckId);
      }
      const posted = await postDocument(client, { ...acting(request), id: body.id, kind: "cash_expense", docDate: body.docDate, truckId, lines: expenseLines(body, truckId) });
      if (posted.created) {
        // The form: its own id, and the pointer at its current document. Nothing asks the owner for a proof.
        const inserted = await client.query(
          `INSERT INTO expenses (id, company_id, document_id, doc_kind, category_id, paid_from, scope, truck_id, amount_minor, currency_code, created_at, created_by)
           VALUES ($1, $2, $3, 'cash_expense', $4, 'cash', $5, $6, $7, $8, $9, $10)
           ON CONFLICT DO NOTHING`,
          [body.expenseId, companyId, body.id, body.categoryId, body.scope, truckId, body.amountMinor, body.currency, posted.document.createdAt, request.auth!.user.id],
        );
        // The id of the expense is taken, by another expense: the document just written is not kept either.
        if (inserted.rowCount !== 1) throw conflict("id_conflict");
      } else {
        // The document was there: the request is the same one again only if it is a version of this very expense.
        const expense = await client.query<{ document_id: string }>("SELECT document_id FROM expenses WHERE company_id = $1 AND id = $2", [companyId, body.expenseId]);
        if (!expense.rows[0] || !(await documentVersions(client, companyId, expense.rows[0].document_id)).includes(body.id)) throw conflict("id_conflict");
      }
      return { created: posted.created, operation: await operationOf(client, companyId, body.id) };
    });
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ operation: result.operation });
  });

  // The correction: the old document is reversed, a new one is written, the expense is changed and pointed at it.
  app.put<{ Params: { expenseId: string }; Body: ExpenseBody }>(
    "/api/cash/expenses/:expenseId",
    { ...cashiers, schema: { params: EXPENSE_PARAMS, body: EXPENSE_EDIT_BODY } },
    async (request, reply) => {
      const body = request.body;
      const companyId = request.auth!.company.id;
      const operation = await act(request, reply, async (client) => {
        const truckId = truckOf(body);
        // Locked first: two corrections of one expense go one after the other.
        const found = await client.query<{ document_id: string; category_id: string; scope: string; truck_id: string | null; currency_code: string }>(
          "SELECT document_id, category_id, scope, truck_id, currency_code FROM expenses WHERE company_id = $1 AND id = $2 AND paid_from = 'cash' FOR UPDATE",
          [companyId, request.params.expenseId],
        );
        const expense = found.rows[0];
        if (!expense) throw notFound();

        let documentId = expense.document_id;
        if (documentId === body.id) {
          // The expense points at this document already: the same correction, asked for again. It is compared with
          // what it wrote, through the document it replaced.
          const previous = await client.query<{ id: string }>("SELECT id FROM documents WHERE company_id = $1 AND replaced_by_document_id = $2", [companyId, body.id]);
          if (!previous.rows[0]) throw conflict("id_conflict");
          documentId = previous.rows[0].id;
        } else {
          // What the correction changes must be allowed now; what it leaves as it was is not asked again, so an old
          // expense whose category or truck has been switched off since can still have its amount corrected.
          if (body.currency !== expense.currency_code) await requireCurrency(client, companyId, body.currency);
          if (String(body.categoryId) !== expense.category_id || body.scope !== expense.scope) await requireCategory(client, companyId, body.categoryId, body.scope);
          if (truckId !== null && String(truckId) !== expense.truck_id) await requireTruck(client, companyId, truckId);
        }
        const replaced = await replaceDocument(client, {
          ...acting(request),
          documentId,
          document: { id: body.id, docDate: body.docDate, truckId, lines: expenseLines(body, truckId) },
        });
        if (replaced.created) {
          // The form keeps its id: files and fuel details hang on it, not on the document.
          await client.query(
            "UPDATE expenses SET document_id = $3, category_id = $4, scope = $5, truck_id = $6, amount_minor = $7, currency_code = $8 WHERE company_id = $1 AND id = $2",
            [companyId, request.params.expenseId, body.id, body.categoryId, body.scope, truckId, body.amountMinor, body.currency],
          );
        }
        return operationOf(client, companyId, body.id);
      });
      if (reply.sent) return reply;
      return { operation };
    },
  );

  // Cancellation without a replacement. The form of an expense stays pointing at the hidden document: that is how it is known as cancelled.
  app.post<{ Params: { id: string } }>("/api/cash/documents/:id/cancel", { ...cashiers, schema: { params: ID_PARAMS } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    const operation = await act(request, reply, async (client) => {
      // Only a document of the cash desk is cancelled here; a reversal is none.
      const [found] = await operationsById(client, companyId, [id]);
      if (!found || found.kind === "reversal") throw notFound();
      await reverseDocument(client, { ...acting(request), documentId: id });
      return operationOf(client, companyId, id);
    });
    if (reply.sent) return reply;
    return { operation };
  });

  // The versions of a document, oldest first: each says who wrote it and when, and who hid it and when.
  app.get<{ Params: { id: string } }>("/api/cash/documents/:id/history", { ...cashiers, schema: { params: ID_PARAMS } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const versions = await operationsById(pool, companyId, await documentVersions(pool, companyId, request.params.id));
    // A reversal is not a version of anything: it has no history of its own.
    if (!versions.some((version) => version.id === request.params.id && version.kind !== "reversal")) return reply.code(404).send({ error: "not_found" });
    return { versions };
  });
}
