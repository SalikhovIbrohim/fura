import type pg from "pg";
import { conflict } from "./forms.js";
import { Refusal, badRequest, notFound } from "./reference.js";

/**
 * The allocation of payments to loads: which load a payment closed, and how far. See docs/data-model.md, 3.2, and
 * the top of migrations/0008_payments.sql. An allocation is marking, not money: it changes nothing in the journal
 * (there a payment credits the client, never a load), only the answer to "which load is unpaid, and for how long".
 * The rows live in `payment_allocations`; those that count are `live_payment_allocations` (the payment stands and
 * the load stands).
 *
 * WHAT THE FORMS USE
 *
 *   lockClients(client, companyId, clientIds)
 *     The first thing of every request that may change allocations: the rows of its clients, locked in the order of
 *     their ids until the transaction ends. Everything about the allocations of one client then goes one request
 *     after another, so a payment and a load recorded at the same moment cannot miss each other.
 *
 *   allocate(client, companyId, clientId, currency, { exceptPaymentId? }) -> the number of pairs written
 *     THE routine, used everywhere. For one client and one currency: what is left unallocated of the client's
 *     payments that stand (oldest first: by the day of the document, then by its number in the order of writing)
 *     goes to what is left unpaid of the client's loads that stand (oldest first: by the day of the load, then by its
 *     id), until one side runs out. What stays unallocated on a payment is a prepayment. It only adds: a row that is
 *     there is never moved, so what a person allocated by hand stays where it was put. Run again, it writes nothing.
 *     It runs after a payment is recorded or corrected, after a load is recorded or its amount changed, after a load
 *     or a payment is cancelled (for what that freed), and after a manual allocation.
 *
 *   setAllocations(client, companyId, paymentId, pairs) -> void
 *     The manual redistribution: the payment ends up with exactly these pairs. A load may be given up to its whole
 *     amount: what other payments hold on it beyond the room that leaves is taken off them, the newest payment first
 *     (the caller then runs `allocate`, which puts what was taken off, and what the payment let go, elsewhere).
 *
 *   releaseLoad(client, companyId, loadId), releasePayment(client, companyId, paymentId)
 *     Removes every row of a load or of a payment: before its currency (or the client of a payment) changes, and
 *     before its amount goes below what is allocated. The caller then runs `allocate`.
 *
 *   paidOf(client, companyId, loadId), allocatedOf(client, companyId, paymentId): the sums that count, as BigInt.
 *
 * THE ORDER OF THE LOCKS: the clients (by id), the loads (by id), the payments (by id), then the rows. The routes of
 * the loads lock their load and then its trip, which fits; a request that locks a load or a payment before it calls
 * anything here has locked its clients first. So has the one other request that holds a load while it waits for
 * another: the correction of an expense that moves a commission from one load to another (cash.ts).
 *
 * Every write goes through the two functions of the database (`allocate_payment`, `release_load_allocations`),
 * which take the locks in that order themselves, and the triggers of the junction check the sums on both sides
 * whatever this file does. Rows are never updated: they are deleted and written anew, and what was replaced is kept
 * by `audit_log`. This is the one place of the server where rows are replaced.
 */

type Id = string | number;

/**
 * What the database refuses about allocations on its own, should a request get past the checks of the code (two
 * requests at once). The other names of migration 0008 are not here on purpose: a request cannot run into them, so
 * one of them is a fault of the server and is answered as one (payment_allocations_no_update,
 * payment_allocations_immutable, payment_allocations_isolation, payment_allocations_created_by_fkey,
 * payments_company_fixed, payments_doc_kind_check, payments_document_fkey, payments_created_by_fkey).
 */
export const ALLOCATION_CONSTRAINTS: Record<string, Refusal> = {
  // The sums, on either side: more than the load is, more than the payment settled.
  payment_allocations_load_sum: conflict("allocation_exceeds_load"),
  payment_allocations_payment_sum: conflict("allocation_exceeds_payment"),
  loads_allocated_check: conflict("allocation_exceeds_load"),
  payments_allocated_check: conflict("allocation_exceeds_payment"),
  // A payment or a load that was cancelled while the request was on its way.
  payment_allocations_live_check: conflict("already_hidden"),
  // A load that is not this company's is no load; one of another client or currency does not go with the payment.
  payment_allocations_load_fkey: conflict("load_mismatch"),
  payment_allocations_payment_fkey: notFound(),
  payment_allocations_pkey: badRequest(),
  payment_allocations_pairs_check: badRequest(),
  payment_allocations_amount_check: badRequest(),
};

/** See the top of this file. A client that is not the company's locks nothing: the request finds that out by itself. */
export async function lockClients(client: pg.PoolClient, companyId: Id, clientIds: readonly Id[]): Promise<void> {
  const ids = [...new Set(clientIds.map(String))];
  if (ids.length === 0) return;
  await client.query("SELECT 1 FROM clients WHERE company_id = $1 AND id = ANY($2::bigint[]) ORDER BY id FOR NO KEY UPDATE", [companyId, ids]);
}

/** What counts as paid of a load: the sum of its allocations whose payment stands (nothing when the load itself is cancelled). */
export async function paidOf(client: pg.PoolClient, companyId: Id, loadId: string): Promise<bigint> {
  const sum = await client.query<{ paid: string }>("SELECT COALESCE(sum(amount_minor), 0)::text AS paid FROM live_payment_allocations WHERE company_id = $1 AND load_id = $2", [companyId, loadId]);
  return BigInt(sum.rows[0]!.paid);
}

/** What counts as allocated of a payment: the sum of its allocations whose load stands. */
export async function allocatedOf(client: pg.PoolClient, companyId: Id, paymentId: string): Promise<bigint> {
  const sum = await client.query<{ allocated: string }>("SELECT COALESCE(sum(amount_minor), 0)::text AS allocated FROM live_payment_allocations WHERE company_id = $1 AND payment_id = $2", [companyId, paymentId]);
  return BigInt(sum.rows[0]!.allocated);
}

/** See the top of this file. */
export async function releaseLoad(client: pg.PoolClient, companyId: Id, loadId: string): Promise<void> {
  await client.query("SELECT release_load_allocations($1, $2)", [companyId, loadId]);
}

type Pair = { loadId: string; amountMinor: bigint };

/** Writes pairs of one payment through the function of the database: all of its rows (`replace`), or these alone. */
async function write(client: pg.PoolClient, companyId: Id, paymentId: string, pairs: readonly Pair[], replace: boolean): Promise<void> {
  await client.query("SELECT allocate_payment($1, $2, $3::uuid[], $4::bigint[], $5)", [companyId, paymentId, pairs.map((pair) => pair.loadId), pairs.map((pair) => pair.amountMinor.toString()), replace]);
}

/** See the top of this file. */
export const releasePayment = (client: pg.PoolClient, companyId: Id, paymentId: string): Promise<void> => write(client, companyId, paymentId, [], true);

const lockLoads = (client: pg.PoolClient, companyId: Id, ids: readonly string[]) => client.query("SELECT 1 FROM loads WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE", [companyId, ids]);
const lockPayments = (client: pg.PoolClient, companyId: Id, ids: readonly string[]) => client.query("SELECT 1 FROM payments WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE", [companyId, ids]);

type Rest = { id: string; rest: bigint };

/** What is left unpaid of the loads of a client in a currency that stand, oldest first; `ids` narrows it to those loads. */
async function unpaidLoads(client: pg.PoolClient, companyId: Id, clientId: Id, currency: string, ids?: readonly string[]): Promise<Rest[]> {
  const found = await client.query<{ id: string; rest: string }>(
    `SELECT l.id, (l.amount_minor - COALESCE((SELECT sum(a.amount_minor) FROM live_payment_allocations a WHERE a.company_id = l.company_id AND a.load_id = l.id), 0))::text AS rest
       FROM live_loads l
      WHERE l.company_id = $1 AND l.client_id = $2 AND l.currency_code = $3 AND ($4::uuid[] IS NULL OR l.id = ANY($4::uuid[]))
      ORDER BY l.load_date, l.id`,
    [companyId, clientId, currency, ids ?? null],
  );
  return found.rows.map((row) => ({ id: row.id, rest: BigInt(row.rest) })).filter((row) => row.rest > 0n);
}

/** What is left unallocated of the payments of a client in a settled currency that stand, oldest first. */
async function unallocatedPayments(client: pg.PoolClient, companyId: Id, clientId: Id, currency: string, ids?: readonly string[]): Promise<Rest[]> {
  const found = await client.query<{ id: string; rest: string }>(
    `SELECT p.id, (p.settled_amount_minor - COALESCE((SELECT sum(a.amount_minor) FROM live_payment_allocations a WHERE a.company_id = p.company_id AND a.payment_id = p.id), 0))::text AS rest
       FROM payments p
       JOIN documents d ON d.company_id = p.company_id AND d.id = p.document_id
      WHERE p.company_id = $1 AND p.client_id = $2 AND p.settled_currency = $3 AND d.hidden_at IS NULL AND ($4::uuid[] IS NULL OR p.id = ANY($4::uuid[]))
      ORDER BY d.doc_date, d.seq`,
    [companyId, clientId, currency, ids ?? null],
  );
  return found.rows.map((row) => ({ id: row.id, rest: BigInt(row.rest) })).filter((row) => row.rest > 0n);
}

/** See the top of this file. */
export async function allocate(client: pg.PoolClient, companyId: Id, clientId: Id, currency: string, options: { exceptPaymentId?: string } = {}): Promise<number> {
  await lockClients(client, companyId, [clientId]);
  const except = (rows: Rest[]) => rows.filter((row) => row.id !== options.exceptPaymentId);
  // Who may take part, as things stand; then the locks in the one order (loads by id, payments by id); then what is
  // left of each, read again with the locks held. Under the lock of the client the second reading says what the
  // first said, unless something wrote past the server: it is the one that counts.
  const candidates = { loads: await unpaidLoads(client, companyId, clientId, currency), payments: except(await unallocatedPayments(client, companyId, clientId, currency)) };
  if (candidates.loads.length === 0 || candidates.payments.length === 0) return 0;
  await lockLoads(
    client,
    companyId,
    candidates.loads.map((load) => load.id),
  );
  await lockPayments(
    client,
    companyId,
    candidates.payments.map((payment) => payment.id),
  );
  const loads = await unpaidLoads(
    client,
    companyId,
    clientId,
    currency,
    candidates.loads.map((load) => load.id),
  );
  const payments = await unallocatedPayments(
    client,
    companyId,
    clientId,
    currency,
    candidates.payments.map((payment) => payment.id),
  );

  // Oldest payment to oldest load, until one side runs out.
  const added = new Map<string, Pair[]>();
  let next = 0;
  for (const payment of payments) {
    while (payment.rest > 0n && next < loads.length) {
      const load = loads[next]!;
      const amount = payment.rest < load.rest ? payment.rest : load.rest;
      added.set(payment.id, [...(added.get(payment.id) ?? []), { loadId: load.id, amountMinor: amount }]);
      payment.rest -= amount;
      load.rest -= amount;
      if (load.rest === 0n) next++;
    }
    if (next >= loads.length) break;
  }

  let written = 0;
  for (const [paymentId, pairs] of added) {
    // A pair that is there already (the payment paid a part of this load before) is replaced by the sum.
    const there = await client.query<{ load_id: string; amount_minor: string }>("SELECT load_id, amount_minor::text AS amount_minor FROM payment_allocations WHERE company_id = $1 AND payment_id = $2 AND load_id = ANY($3::uuid[])", [
      companyId,
      paymentId,
      pairs.map((pair) => pair.loadId),
    ]);
    const before = new Map(there.rows.map((row) => [row.load_id, BigInt(row.amount_minor)]));
    await write(
      client,
      companyId,
      paymentId,
      pairs.map((pair) => ({ loadId: pair.loadId, amountMinor: pair.amountMinor + (before.get(pair.loadId) ?? 0n) })),
      false,
    );
    written += pairs.length;
  }
  return written;
}

/**
 * See the top of this file. The caller has locked the client and the payment, and has seen that the payment stands,
 * that every load is a load of the same client and currency that stands, that no load is given more than its amount
 * and all of them together no more than the payment settled. The database checks the same again.
 */
export async function setAllocations(client: pg.PoolClient, companyId: Id, paymentId: string, pairs: readonly Pair[]): Promise<void> {
  const loadIds = pairs.map((pair) => pair.loadId);
  await lockLoads(client, companyId, loadIds);
  // What other payments hold on these loads, the newest payment first: the first to give way.
  const held = await client.query<{ payment_id: string; load_id: string; amount_minor: string; load_amount: string }>(
    `SELECT a.payment_id, a.load_id, a.amount_minor::text AS amount_minor, l.amount_minor::text AS load_amount
       FROM live_payment_allocations a
       JOIN loads l ON l.company_id = a.company_id AND l.id = a.load_id
       JOIN payments p ON p.company_id = a.company_id AND p.id = a.payment_id
       JOIN documents d ON d.company_id = p.company_id AND d.id = p.document_id
      WHERE a.company_id = $1 AND a.load_id = ANY($2::uuid[]) AND a.payment_id <> $3
      ORDER BY d.doc_date DESC, d.seq DESC`,
    [companyId, loadIds, paymentId],
  );
  await lockPayments(client, companyId, [...new Set([paymentId, ...held.rows.map((row) => row.payment_id)])]);
  // First the payment lets go of everything it has, then the others make room, then the payment takes its pairs:
  // the sums hold at every step, as the triggers ask.
  await releasePayment(client, companyId, paymentId);
  const wanted = new Map(pairs.map((pair) => [pair.loadId, pair.amountMinor]));
  const others = new Map<string, bigint>();
  for (const row of held.rows) others.set(row.load_id, (others.get(row.load_id) ?? 0n) + BigInt(row.amount_minor));
  const shrunk = new Map<string, Pair[]>();
  for (const row of held.rows) {
    const excess = (others.get(row.load_id) ?? 0n) + wanted.get(row.load_id)! - BigInt(row.load_amount);
    if (excess <= 0n) continue;
    const amount = BigInt(row.amount_minor);
    const taken = excess < amount ? excess : amount;
    others.set(row.load_id, others.get(row.load_id)! - taken);
    shrunk.set(row.payment_id, [...(shrunk.get(row.payment_id) ?? []), { loadId: row.load_id, amountMinor: amount - taken }]);
  }
  // In the order of the ids of the payments, as they were locked.
  for (const other of [...shrunk.keys()].sort()) await write(client, companyId, other, shrunk.get(other)!, false);
  await write(client, companyId, paymentId, pairs, true);
}
