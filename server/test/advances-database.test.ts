import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCEPTED, CHECK, FOREIGN_KEY, NOT_NULL, UNIQUE, attempt, insertDocument, insertLine, insertReversal, insertTrip, insertTripInTransit, rejected, uuid, type Refused } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * What the database itself refuses about advances and wallets, whatever the code above it does. Every test here goes
 * past the server and writes SQL straight into the tables, the way a bug in a later ticket would. Two companies:
 * whatever the first may not do with its own rows, it may not do with the rows of the second either.
 */
describe("the database of advances", () => {
  let app: TestApp;
  let pool: pg.Pool;
  let first: number;
  let second: number;
  let owner: number;
  let driverA: number;
  let driverB: number;
  /** A trip of driver A and a trip of driver B, both on the road, each on a truck of its own. */
  let tripA: { id: number; truck: number };
  let tripB: { id: number; truck: number };
  /** The second company: a driver, a trip of his, and a member. */
  let other: { driver: number; trip: number; truck: number; user: number };

  const idOf = async (sql: string, params: unknown[] = []): Promise<number> => Number((await pool.query<{ id: string }>(sql, params)).rows[0]!.id);
  const one = async <Row extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<Row> => (await pool.query<Row>(sql, params)).rows[0]!;
  const refusal = (code: string, constraint: string): Refused => ({ code, constraint });
  const RATE: Record<string, number> = { USD: 1, UZS: 12500 };
  const cents = (amount: number, currency: string) => Math.round(amount / RATE[currency]!);

  /** In a transaction of its own, committed. */
  const committed = async <Result>(work: (client: pg.PoolClient) => Promise<Result>): Promise<Result> => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  };

  type Spec = { companyId?: number; driverId?: number; tripId?: number | null; truckId?: number | null; amount?: number; currency?: string; day?: string };
  type Db = pg.Pool | pg.PoolClient;

  /** The issue of an advance, written straight into the journal: Dr advance_pending of the driver / Cr cash. */
  const issueDocument = async (db: Db, id: string, spec: Spec = {}): Promise<void> => {
    const [companyId, driverId, amount, currency] = [spec.companyId ?? first, spec.driverId ?? driverA, spec.amount ?? 50000, spec.currency ?? "USD"];
    await insertDocument(db, companyId, id, "advance_issue", spec.day ?? "2026-11-20", spec.tripId == null ? {} : { trip_id: spec.tripId, truck_id: spec.truckId });
    await insertLine(db, companyId, id, "advance_pending", currency, amount, RATE[currency]!, cents(amount, currency), { driver_id: driverId });
    await insertLine(db, companyId, id, "cash", currency, -amount, RATE[currency]!, -cents(amount, currency));
  };

  /** The confirmation of an advance as the server writes it: the line of the issue moved to the wallet. `usd` and `rate` say otherwise when the test wants a wrong one. */
  const confirmDocument = async (db: Db, id: string, spec: Spec & { usd?: number; rate?: number; wallet?: number; kind?: string } = {}): Promise<void> => {
    const [companyId, driverId, amount, currency] = [spec.companyId ?? first, spec.driverId ?? driverA, spec.amount ?? 50000, spec.currency ?? "USD"];
    const [rate, usd] = [spec.rate ?? RATE[currency]!, spec.usd ?? cents(amount, currency)];
    await insertDocument(db, companyId, id, spec.kind ?? "advance_confirm", spec.day ?? "2026-11-23");
    await insertLine(db, companyId, id, "driver_wallet", currency, amount, rate, usd, { driver_id: spec.wallet ?? driverId });
    await insertLine(db, companyId, id, "advance_pending", currency, -amount, rate, -usd, { driver_id: driverId });
  };

  const ROW = "INSERT INTO advances (id, company_id, driver_id, trip_id, amount_minor, currency_code, issue_document_id) VALUES ($1, $2, $3, $4, $5, $6, $7)";
  const insertRow = (db: Db, id: string, documentId: string, spec: Spec = {}) => db.query(ROW, [id, spec.companyId ?? first, spec.driverId ?? driverA, spec.tripId ?? null, spec.amount ?? 50000, spec.currency ?? "USD", documentId]);

  /** An advance that waits for its driver, written straight into the tables: 500.00 dollars to driver A unless said. */
  const advance = (spec: Spec = {}): Promise<{ id: string; issue: string }> =>
    committed(async (client) => {
      const [id, issue] = [uuid(), uuid()];
      await issueDocument(client, issue, spec);
      await insertRow(client, id, issue, spec);
      return { id, issue };
    });

  const CONFIRM = "UPDATE advances SET confirm_document_id = $2, confirmed_at = '2026-11-23T10:00:00Z', confirmed_by = $3 WHERE id = $1";
  /** An advance that its driver has confirmed. */
  const confirmedAdvance = async (spec: Spec = {}): Promise<{ id: string; issue: string; confirm: string }> => {
    const waiting = await advance(spec);
    const confirm = uuid();
    await committed(async (client) => {
      await confirmDocument(client, confirm, spec);
      await client.query(CONFIRM, [waiting.id, confirm, spec.companyId === second ? other.user : owner]);
    });
    return { ...waiting, confirm };
  };

  /** What the database answers to an advance row over an issue of 500.00 dollars to driver A that is written with it. */
  const row = (changes: Spec & { issueOf?: Spec; documentId?: string; extra?: Record<string, unknown> } = {}) =>
    attempt(pool, async (client) => {
      const documentId = changes.documentId ?? uuid();
      if (changes.documentId === undefined) await issueDocument(client, documentId, changes.issueOf ?? changes);
      const names = Object.keys(changes.extra ?? {});
      await client.query(
        `INSERT INTO advances (id, company_id, driver_id, trip_id, amount_minor, currency_code, issue_document_id${names.map((name) => `, ${name}`).join("")})
         VALUES ($1, $2, $3, $4, $5, $6, $7${names.map((_name, index) => `, $${index + 8}`).join("")})`,
        [uuid(), changes.companyId ?? first, changes.driverId ?? driverA, changes.tripId ?? null, changes.amount ?? 50000, changes.currency ?? "USD", documentId, ...Object.values(changes.extra ?? {})],
      );
    });

  /** Reverses a document as the server does: the reversal, which hides it. What the database answers to it. */
  const tryReverse = async (documentId: string): Promise<Refused> => {
    const target = await one<{ company_id: string; day: string; trip_id: string | null; truck_id: string | null }>("SELECT company_id, to_char(doc_date, 'YYYY-MM-DD') AS day, trip_id, truck_id FROM documents WHERE id = $1", [documentId]);
    // The reversal is about what its target is about: the same trip and truck.
    return attempt(pool, (client) => insertReversal(client, target.company_id, documentId, uuid(), target.day, target.trip_id === null ? {} : { trip_id: target.trip_id, truck_id: target.truck_id }));
  };

  beforeAll(async () => {
    app = await startTestApp();
    pool = new pg.Pool({ connectionString: app.databaseUrl, max: 20 });
    first = (await app.admin.createCompany("First")).id;
    second = (await app.admin.createCompany("Second")).id;
    owner = (await app.admin.addMember(first, 92001, "Владелец", "owner")).userId;
    const driver = (companyId: number, name: string) => idOf("INSERT INTO drivers (company_id, name) VALUES ($1, $2) RETURNING id", [companyId, name]);
    const truck = (companyId: number, plate: string) => idOf("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, $2, 'tent') RETURNING id", [companyId, plate]);
    [driverA, driverB] = [await driver(first, "A"), await driver(first, "B")];
    const [truckA, truckB, truckC] = [await truck(first, "90 A 001 AA"), await truck(first, "90 A 002 AA"), await truck(second, "90 B 001 BB")];
    tripA = { id: await insertTripInTransit(pool, first, truckA, driverA), truck: truckA };
    tripB = { id: await insertTripInTransit(pool, first, truckB, driverB), truck: truckB };
    const theirDriver = await driver(second, "Other");
    other = { driver: theirDriver, trip: await insertTripInTransit(pool, second, truckC, theirDriver), truck: truckC, user: (await app.admin.addMember(second, 92002, "Их владелец", "owner")).userId };
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  describe("an advance", () => {
    it("is written with the issue it points at, and with a trip of its own driver", async () => {
      expect(await row()).toEqual(ACCEPTED);
      expect(await row({ tripId: tripA.id, truckId: tripA.truck })).toEqual(ACCEPTED);
      expect(await row({ currency: "UZS", amount: 625000000 })).toEqual(ACCEPTED);
    });

    it("is not tied to a trip of another driver, of another company, or to no trip at all", async () => {
      // The trip of driver B, for an advance to driver A.
      expect(await row({ tripId: tripB.id, truckId: tripB.truck })).toEqual(refusal(FOREIGN_KEY, "advances_trip_driver_fkey"));
      // A trip of the other company: the single key says so first.
      expect(await row({ tripId: other.trip, issueOf: {} })).toMatchObject({ code: FOREIGN_KEY });
      expect(await row({ tripId: 999_999_999, issueOf: {} })).toMatchObject({ code: FOREIGN_KEY });
      // And an advance that is there is not moved to one.
      const waiting = await advance({ tripId: tripA.id, truckId: tripA.truck });
      expect(await rejected(pool, "UPDATE advances SET trip_id = $2 WHERE id = $1", [waiting.id, tripB.id])).toMatchObject({ code: expect.stringMatching(/^(23503|23514)$/) });
    });

    it("keeps the driver of a trip it names: the trip does not change hands under it", async () => {
      const truck = await idOf("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '90 A 003 AA', 'tent') RETURNING id", [first]);
      const created = await insertTrip(pool, first, truck, driverA);
      expect(await row({ tripId: created, truckId: truck })).toEqual(ACCEPTED);

      expect(await rejected(pool, "UPDATE trips SET driver_id = $2 WHERE id = $1", [created, driverB])).toEqual(refusal(FOREIGN_KEY, "advances_trip_driver_fkey"));
    });

    it("names a driver, a currency and a member of its own company", async () => {
      expect(await row({ driverId: other.driver, issueOf: {} })).toEqual(refusal(FOREIGN_KEY, "advances_driver_fkey"));
      expect(await row({ driverId: 999_999_999, issueOf: {} })).toEqual(refusal(FOREIGN_KEY, "advances_driver_fkey"));
      expect(await row({ currency: "XXX", issueOf: {} })).toEqual(refusal(FOREIGN_KEY, "advances_currency_fkey"));
      expect(await row({ extra: { created_by: other.user } })).toEqual(refusal(FOREIGN_KEY, "advances_created_by_fkey"));
      // The driver is not left out.
      expect(await attempt(pool, (client) => client.query("INSERT INTO advances (id, company_id, amount_minor, currency_code, issue_document_id) VALUES ($1, $2, 100, 'USD', $3)", [uuid(), first, uuid()]))).toMatchObject({ code: NOT_NULL });
    });

    it("has an amount above zero", async () => {
      expect(await row({ amount: 0, issueOf: {} })).toEqual(refusal(CHECK, "advances_amount_check"));
      expect(await row({ amount: -50000, issueOf: {} })).toEqual(refusal(CHECK, "advances_amount_check"));
    });

    it("points at a document of its own company that is an issue, and no two advances at one document", async () => {
      // No document at all; a document of another kind; a document of the other company.
      expect(await row({ documentId: uuid() })).toEqual(refusal(FOREIGN_KEY, "advances_issue_document_fkey"));
      expect(
        await attempt(pool, async (client) => {
          const documentId = uuid();
          await insertDocument(client, first, documentId, "owner_withdrawal", "2026-11-20");
          await insertLine(client, first, documentId, "owner_equity", "USD", 50000, 1, 50000);
          await insertLine(client, first, documentId, "cash", "USD", -50000, 1, -50000);
          await insertRow(client, uuid(), documentId);
        }),
      ).toEqual(refusal(FOREIGN_KEY, "advances_issue_document_fkey"));
      expect(
        await attempt(pool, async (client) => {
          const documentId = uuid();
          await issueDocument(client, documentId, { companyId: second, driverId: other.driver });
          await insertRow(client, uuid(), documentId);
        }),
      ).toEqual(refusal(FOREIGN_KEY, "advances_issue_document_fkey"));
      expect(await row({ extra: { issue_kind: "advance_confirm" } })).toEqual(refusal(CHECK, "advances_issue_kind_check"));

      const waiting = await advance();
      expect(await row({ documentId: waiting.issue })).toEqual(refusal(UNIQUE, "advances_issue_document_key"));
    });

    it("says what its issue says: the driver, the trip, the currency and the amount", async () => {
      expect(await row({ driverId: driverB, issueOf: { driverId: driverA } })).toEqual(refusal(CHECK, "advances_issue_mirror"));
      expect(await row({ amount: 60000, issueOf: { amount: 50000 } })).toEqual(refusal(CHECK, "advances_issue_mirror"));
      expect(await row({ currency: "UZS", issueOf: { currency: "USD" } })).toEqual(refusal(CHECK, "advances_issue_mirror"));
      expect(await row({ tripId: tripA.id, issueOf: {} })).toEqual(refusal(CHECK, "advances_issue_mirror"));
      expect(await row({ issueOf: { tripId: tripA.id, truckId: tripA.truck } })).toEqual(refusal(CHECK, "advances_issue_mirror"));
      // An issue that also does something else is not the issue of an advance.
      expect(
        await attempt(pool, async (client) => {
          const documentId = uuid();
          await issueDocument(client, documentId);
          await insertLine(client, first, documentId, "cash", "USD", 100, 1, 100);
          await insertLine(client, first, documentId, "owner_equity", "USD", -100, 1, -100);
          await insertRow(client, uuid(), documentId);
        }),
      ).toEqual(refusal(CHECK, "advances_issue_mirror"));
      // Not even when the lines are added after the advance was checked, in the same transaction.
      expect(
        await attempt(pool, async (client) => {
          const documentId = uuid();
          await issueDocument(client, documentId);
          await insertRow(client, uuid(), documentId);
          await client.query("SET CONSTRAINTS ALL IMMEDIATE");
          await client.query("SET CONSTRAINTS ALL DEFERRED");
          await insertLine(client, first, documentId, "cash", "USD", 100, 1, 100);
          await insertLine(client, first, documentId, "owner_equity", "USD", -100, 1, -100);
        }),
      ).toEqual(refusal(CHECK, "advances_issue_mirror"));
    });

    it("is born waiting: a new row is not confirmed", async () => {
      expect(
        await attempt(pool, async (client) => {
          const [issue, confirm] = [uuid(), uuid()];
          await issueDocument(client, issue);
          await confirmDocument(client, confirm);
          await client.query(`${ROW.replace("issue_document_id)", "issue_document_id, confirm_document_id, confirmed_at)").replace("$7)", "$7, $8, now())")}`, [uuid(), first, driverA, null, 50000, "USD", issue, confirm]);
        }),
      ).toEqual(refusal(CHECK, "advances_new_check"));
    });

    it("changes its driver, its trip, its currency and its amount only with a new issue that replaced the old one", async () => {
      const waiting = await advance();

      for (const [column, value] of [["driver_id", driverB], ["amount_minor", 60000], ["currency_code", "UZS"], ["trip_id", tripA.id]] as const) {
        expect(await rejected(pool, `UPDATE advances SET ${column} = $2 WHERE id = $1`, [waiting.id, value]), column).toEqual(refusal(CHECK, "advances_correction_only"));
      }
      // Pointed at another issue that did not replace the first: not a correction either.
      const stray = uuid();
      expect(
        await attempt(pool, async (client) => {
          await issueDocument(client, stray, { amount: 60000 });
          await client.query("UPDATE advances SET issue_document_id = $2, amount_minor = 60000 WHERE id = $1", [waiting.id, stray]);
        }),
      ).toEqual(refusal(CHECK, "advances_correction_only"));
      expect(await rejected(pool, "UPDATE advances SET company_id = $2 WHERE id = $1", [waiting.id, second])).toEqual(refusal(CHECK, "advances_company_fixed"));

      // The correction as the server writes it: the old issue reversed and replaced, the advance pointed at the new one.
      const next = uuid();
      expect(
        await attempt(pool, async (client) => {
          await insertReversal(client, first, waiting.issue, uuid(), "2026-11-20");
          await issueDocument(client, next, { driverId: driverB, amount: 60000 });
          await client.query("UPDATE documents SET replaced_by_document_id = $2 WHERE id = $1", [waiting.issue, next]);
          await client.query("UPDATE advances SET issue_document_id = $2, driver_id = $3, amount_minor = 60000 WHERE id = $1", [waiting.id, next, driverB]);
        }),
      ).toEqual(ACCEPTED);
      expect(await one("SELECT driver_id::int AS driver, amount_minor::int AS amount, issue_document_id AS issue FROM advances WHERE id = $1", [waiting.id])).toEqual({ driver: driverB, amount: 60000, issue: next });
      // And the history has what it said before.
      expect((await one<{ before: { driver_id: number; amount_minor: number } }>("SELECT before FROM audit_log WHERE table_name = 'advances' AND row_id = $1 AND before IS NOT NULL ORDER BY id DESC LIMIT 1", [waiting.id])).before).toMatchObject({ driver_id: driverA, amount_minor: 50000 });
    });
  });

  describe("a confirmation", () => {
    it("is one fact: the document and the moment come and go together", async () => {
      const waiting = await advance();
      const confirm = uuid();
      await committed((client) => confirmDocument(client, confirm));

      // The moment without the document, and the document without the moment.
      expect(await rejected(pool, "UPDATE advances SET confirmed_at = now() WHERE id = $1", [waiting.id])).toEqual(refusal(CHECK, "advances_confirmed_check"));
      expect(await rejected(pool, "UPDATE advances SET confirm_document_id = $2 WHERE id = $1", [waiting.id, confirm])).toEqual(refusal(CHECK, "advances_confirmed_check"));
      // Who confirmed, without a confirmation.
      expect(await rejected(pool, "UPDATE advances SET confirmed_by = $2 WHERE id = $1", [waiting.id, owner])).toEqual(refusal(CHECK, "advances_confirmed_by_check"));
      // A member of another company confirms nothing here.
      expect(await rejected(pool, CONFIRM, [waiting.id, confirm, other.user])).toEqual(refusal(FOREIGN_KEY, "advances_confirmed_by_fkey"));

      expect(await rejected(pool, CONFIRM, [waiting.id, confirm, owner])).toEqual(ACCEPTED);
    });

    it("is not the issue itself, is a document of the right kind and company, and is the confirmation of one advance", async () => {
      const waiting = await advance();
      // The issue as its own confirmation.
      expect(await rejected(pool, CONFIRM, [waiting.id, waiting.issue, owner])).toEqual(refusal(CHECK, "advances_documents_differ_check"));
      // The issue of another advance: a document of the wrong kind.
      const another = await advance();
      expect(await rejected(pool, CONFIRM, [waiting.id, another.issue, owner])).toEqual(refusal(FOREIGN_KEY, "advances_confirm_document_fkey"));
      // A document that moves the same money and is of another kind.
      const wrongKind = uuid();
      expect(
        await attempt(pool, async (client) => {
          await confirmDocument(client, wrongKind, { kind: "exchange" });
          await client.query(CONFIRM, [waiting.id, wrongKind, owner]);
        }),
      ).toEqual(refusal(FOREIGN_KEY, "advances_confirm_document_fkey"));
      expect(await rejected(pool, CONFIRM, [waiting.id, uuid(), owner])).toEqual(refusal(FOREIGN_KEY, "advances_confirm_document_fkey"));
      expect(await rejected(pool, "UPDATE advances SET confirm_kind = 'advance_issue' WHERE id = $1", [waiting.id])).toEqual(refusal(CHECK, "advances_confirm_kind_check"));
      // A confirmation of the other company.
      const theirs = await confirmedAdvance({ companyId: second, driverId: other.driver });
      expect(await rejected(pool, CONFIRM, [waiting.id, theirs.confirm, owner])).toMatchObject({ code: expect.stringMatching(/^(23503|23505)$/) });

      // The confirmation of one advance is not the confirmation of a second.
      const taken = await confirmedAdvance();
      expect(await rejected(pool, CONFIRM, [waiting.id, taken.confirm, owner])).toEqual(refusal(UNIQUE, "advances_confirm_document_key"));
    });

    it("moves what the issue put on advance_pending, at the value it was issued at: nothing else is a confirmation", async () => {
      // 6 250 000.00 soums issued at 12 500: 500.00 dollars.
      const spec = { currency: "UZS", amount: 625000000 };
      const confirming = async (changes: Parameters<typeof confirmDocument>[2]): Promise<Refused> => {
        const waiting = await advance(spec);
        return attempt(pool, async (client) => {
          const confirm = uuid();
          await confirmDocument(client, confirm, { ...spec, ...changes });
          await client.query(CONFIRM, [waiting.id, confirm, owner]);
        });
      };

      // At the rate of the day of the confirmation (12 800: 488.28) instead of the rate of the issue.
      expect(await confirming({ rate: 12800, usd: 48828 })).toEqual(refusal(CHECK, "advances_confirm_mirror"));
      // The rate of the issue, and a cent off.
      expect(await confirming({ usd: 50001 })).toEqual(refusal(CHECK, "advances_confirm_mirror"));
      // Another amount; another driver's wallet; another driver altogether.
      expect(await confirming({ amount: 600000000 })).toEqual(refusal(CHECK, "advances_confirm_mirror"));
      expect(await confirming({ wallet: driverB })).toEqual(refusal(CHECK, "advances_confirm_mirror"));
      expect(await confirming({ driverId: driverB })).toEqual(refusal(CHECK, "advances_confirm_mirror"));
      // A confirmation that also does something else, the lines added after the advance was checked in the same
      // transaction: more money into the wallet out of the cash desk, or lines of accounts an advance has nothing to do with.
      for (const extra of [
        ["driver_wallet", "cash"],
        ["owner_equity", "cash"],
      ] as const) {
        const late = await advance(spec);
        expect(
          await attempt(pool, async (client) => {
            const confirm = uuid();
            await confirmDocument(client, confirm, spec);
            await client.query(CONFIRM, [late.id, confirm, owner]);
            await client.query("SET CONSTRAINTS ALL IMMEDIATE");
            await client.query("SET CONSTRAINTS ALL DEFERRED");
            await insertLine(client, first, confirm, extra[0], "USD", 100, 1, 100, extra[0] === "driver_wallet" ? { driver_id: driverA } : {});
            await insertLine(client, first, confirm, extra[1], "USD", -100, 1, -100);
          }),
          extra[0],
        ).toEqual(refusal(CHECK, "advances_confirm_mirror"));
      }
      // The very line of the issue: accepted, and nothing is left waiting.
      const waiting = await advance(spec);
      const confirm = uuid();
      expect(
        await attempt(pool, async (client) => {
          await confirmDocument(client, confirm, spec);
          await client.query(CONFIRM, [waiting.id, confirm, owner]);
        }),
      ).toEqual(ACCEPTED);
      expect(await one("SELECT sum(amount_minor)::int AS amount, sum(usd_minor)::int AS usd FROM entry_lines WHERE account = 'advance_pending' AND document_id IN ($1, $2)", [waiting.issue, confirm])).toEqual({ amount: 0, usd: 0 });
    });

    it("is not given to an advance whose issue is reversed, by a document that is reversed, or in place of another", async () => {
      const cancelled = await advance();
      expect(await tryReverse(cancelled.issue)).toEqual(ACCEPTED);
      const confirm = uuid();
      expect(
        await attempt(pool, async (client) => {
          await confirmDocument(client, confirm);
          await client.query(CONFIRM, [cancelled.id, confirm, owner]);
        }),
      ).toEqual(refusal(CHECK, "advances_issue_cancelled"));

      // A confirmation that was reversed confirms nothing again.
      const waiting = await advance();
      const reversed = uuid();
      await committed(async (client) => {
        await confirmDocument(client, reversed);
        await insertReversal(client, first, reversed, uuid(), "2026-11-23");
      });
      expect(await rejected(pool, CONFIRM, [waiting.id, reversed, owner])).toEqual(refusal(CHECK, "advances_confirm_hidden"));

      // A confirmed advance is not handed another confirmation in place of the one it has.
      const confirmed = await confirmedAdvance();
      const second = uuid();
      expect(
        await attempt(pool, async (client) => {
          await confirmDocument(client, second);
          await client.query(CONFIRM, [confirmed.id, second, owner]);
        }),
      ).toEqual(refusal(CHECK, "advances_confirm_once"));
    });
  });

  describe("what depends on what", () => {
    it("the issue of a confirmed advance is not reversed, and a confirmed advance is not corrected", async () => {
      const confirmed = await confirmedAdvance();

      expect(await tryReverse(confirmed.issue)).toEqual(refusal(CHECK, "advances_issue_confirmed"));
      expect((await one<{ hidden: boolean }>("SELECT hidden_at IS NOT NULL AS hidden FROM documents WHERE id = $1", [confirmed.issue])).hidden).toBe(false);
      // Pointed at another issue: not while it is confirmed.
      const next = uuid();
      expect(
        await attempt(pool, async (client) => {
          await issueDocument(client, next);
          await client.query("UPDATE advances SET issue_document_id = $2 WHERE id = $1", [confirmed.id, next]);
        }),
      ).toEqual(refusal(CHECK, "advances_confirmed_fixed"));
      // The issue of an advance that waits is reversed like any document.
      const waiting = await advance();
      expect(await tryReverse(waiting.issue)).toEqual(ACCEPTED);
    });

    it("a confirmation is taken back by reversing its document, after the advance has let go of it, and only so", async () => {
      const confirmed = await confirmedAdvance();
      const RELEASE = "UPDATE advances SET confirm_document_id = NULL, confirmed_at = NULL, confirmed_by = NULL WHERE id = $1";

      // The document reversed while the advance still points at it.
      expect(await tryReverse(confirmed.confirm)).toEqual(refusal(CHECK, "advances_confirm_pointed"));
      // The advance lets go, and the document is left standing: the money would stay in the wallet.
      expect(await rejected(pool, RELEASE, [confirmed.id])).toEqual(refusal(CHECK, "advances_confirm_left"));
      expect((await one<{ confirm: string }>("SELECT confirm_document_id AS confirm FROM advances WHERE id = $1", [confirmed.id])).confirm).toBe(confirmed.confirm);

      // Both, in one transaction: the advance waits again, the wallet is as it was, and the issue can be reversed.
      expect(
        await attempt(pool, async (client) => {
          await client.query(RELEASE, [confirmed.id]);
          await insertReversal(client, first, confirmed.confirm, uuid(), "2026-11-23");
        }),
      ).toEqual(ACCEPTED);
      expect(await one("SELECT confirm_document_id AS confirm, confirmed_at AS at FROM advances WHERE id = $1", [confirmed.id])).toEqual({ confirm: null, at: null });
      expect(await tryReverse(confirmed.issue)).toEqual(ACCEPTED);
    });

    it("a confirmation and a reversal of the issue that meet in the database leave one of the two, never both", async () => {
      for (let round = 0; round < 10; round++) {
        const waiting = await advance();
        const confirm = uuid();
        const confirming = attempt(pool, async (client) => {
          await confirmDocument(client, confirm);
          await client.query(CONFIRM, [waiting.id, confirm, owner]);
        });
        const [confirmed, reversed] = await Promise.all([confirming, tryReverse(waiting.issue)]);

        const state = await one<{ confirmed: boolean; cancelled: boolean }>(
          "SELECT a.confirm_document_id IS NOT NULL AS confirmed, d.hidden_at IS NOT NULL AS cancelled FROM advances a JOIN documents d ON d.id = a.issue_document_id WHERE a.id = $1",
          [waiting.id],
        );
        expect([confirmed.code === "accepted", reversed.code === "accepted"], JSON.stringify({ confirmed, reversed })).toContain(true);
        expect(state.confirmed && state.cancelled, JSON.stringify({ confirmed, reversed })).toBe(false);
        expect(state.confirmed).toBe(confirmed.code === "accepted");
        expect(state.cancelled).toBe(reversed.code === "accepted");
      }
    });
  });

  describe("what is said once", () => {
    it("an advance is never deleted, one by one or all at once: with its row gone the issue of a confirmed advance could be reversed", async () => {
      const confirmed = await confirmedAdvance();
      const waiting = await advance();
      const cancelled = await advance();
      expect(await tryReverse(cancelled.issue)).toEqual(ACCEPTED);

      for (const id of [confirmed.id, waiting.id, cancelled.id]) expect(await rejected(pool, "DELETE FROM advances WHERE id = $1", [id])).toEqual(refusal(CHECK, "advances_immutable"));
      expect(await rejected(pool, "DELETE FROM advances")).toEqual(refusal(CHECK, "advances_immutable"));
      // Since the records of the drivers (migration 0020) name an advance, PostgreSQL itself refuses to empty the table
      // before the trigger is asked; with the records emptied in the same statement it is the trigger that refuses.
      expect(await rejected(pool, "TRUNCATE advances")).toMatchObject({ code: "0A000" });
      expect(await rejected(pool, "TRUNCATE advances CASCADE")).not.toEqual(ACCEPTED);
      // Not in the transaction that reverses the issue either: the row, and with it the guard of the issue, stay.
      expect(
        await attempt(pool, async (client) => {
          await client.query("DELETE FROM advances WHERE id = $1", [confirmed.id]);
          await insertReversal(client, first, confirmed.issue, uuid(), "2026-11-20");
        }),
      ).toEqual(refusal(CHECK, "advances_immutable"));

      expect((await one<{ n: number }>("SELECT count(*)::int AS n FROM advances WHERE id = ANY($1::uuid[])", [[confirmed.id, waiting.id, cancelled.id]])).n).toBe(3);
      // So the money that is in the wallet stays out of the cash desk: the issue of the confirmed one is not reversed.
      expect(await tryReverse(confirmed.issue)).toEqual(refusal(CHECK, "advances_issue_confirmed"));
      expect(await one("SELECT hidden_at IS NOT NULL AS hidden FROM documents WHERE id = $1", [confirmed.issue])).toEqual({ hidden: false });
    });

    it("its id, who issued it and when do not change", async () => {
      const waiting = await advance();
      const before = await one("SELECT * FROM advances WHERE id = $1", [waiting.id]);

      expect(await rejected(pool, "UPDATE advances SET id = $2 WHERE id = $1", [waiting.id, uuid()])).toEqual(refusal(CHECK, "advances_origin_fixed"));
      expect(await rejected(pool, "UPDATE advances SET created_at = '2020-01-01T00:00:00Z' WHERE id = $1", [waiting.id])).toEqual(refusal(CHECK, "advances_origin_fixed"));
      expect(await rejected(pool, "UPDATE advances SET created_by = $2 WHERE id = $1", [waiting.id, owner])).toEqual(refusal(CHECK, "advances_origin_fixed"));

      expect(await one("SELECT * FROM advances WHERE id = $1", [waiting.id])).toEqual(before);
    });

    it("who confirmed it and when do not change while the confirmation stands; they go with it when it is taken back", async () => {
      const confirmed = await confirmedAdvance();
      const before = await one("SELECT confirm_document_id, confirmed_at, confirmed_by FROM advances WHERE id = $1", [confirmed.id]);
      expect(before).toMatchObject({ confirm_document_id: confirmed.confirm, confirmed_by: String(owner) });

      expect(await rejected(pool, "UPDATE advances SET confirmed_at = '2020-01-01T00:00:00Z' WHERE id = $1", [confirmed.id])).toEqual(refusal(CHECK, "advances_confirmation_fixed"));
      expect(await rejected(pool, "UPDATE advances SET confirmed_by = NULL WHERE id = $1", [confirmed.id])).toEqual(refusal(CHECK, "advances_confirmation_fixed"));
      const another = (await app.admin.addMember(first, 92003, "Другой", "driver")).userId;
      expect(await rejected(pool, "UPDATE advances SET confirmed_by = $2 WHERE id = $1", [confirmed.id, another])).toEqual(refusal(CHECK, "advances_confirmation_fixed"));
      expect(await one("SELECT confirm_document_id, confirmed_at, confirmed_by FROM advances WHERE id = $1", [confirmed.id])).toEqual(before);

      // An update that says nothing new about the confirmation is none of this guard's business.
      expect(await rejected(pool, "UPDATE advances SET confirmed_at = confirmed_at, confirmed_by = confirmed_by WHERE id = $1", [confirmed.id])).toEqual(ACCEPTED);
      // Taken back, as the server does it: the three go together, and the advance can be confirmed anew by somebody else.
      expect(
        await attempt(pool, async (client) => {
          await client.query("UPDATE advances SET confirm_document_id = NULL, confirmed_at = NULL, confirmed_by = NULL WHERE id = $1", [confirmed.id]);
          await insertReversal(client, first, confirmed.confirm, uuid(), "2026-11-23");
        }),
      ).toEqual(ACCEPTED);
      const again = uuid();
      expect(
        await attempt(pool, async (client) => {
          await confirmDocument(client, again);
          await client.query("UPDATE advances SET confirm_document_id = $2, confirmed_at = '2026-11-24T10:00:00Z', confirmed_by = $3 WHERE id = $1", [confirmed.id, again, another]);
        }),
      ).toEqual(ACCEPTED);
      expect(await one("SELECT confirm_document_id, confirmed_by FROM advances WHERE id = $1", [confirmed.id])).toEqual({ confirm_document_id: again, confirmed_by: String(another) });
    });
  });

  describe("a wallet line", () => {
    it("names its driver, a driver of its own company, and nothing else", async () => {
      const line = (account: string, dimensions: Parameters<typeof insertLine>[8]) =>
        attempt(pool, async (client) => {
          const id = uuid();
          await insertDocument(client, first, id, "wallet_return", "2026-11-20");
          await insertLine(client, first, id, "cash", "USD", 10000, 1, 10000);
          await insertLine(client, first, id, account, "USD", -10000, 1, -10000, dimensions);
        });

      for (const account of ["driver_wallet", "advance_pending"]) {
        expect(await line(account, { driver_id: driverA }), account).toEqual(ACCEPTED);
        // Without a driver; with a driver of another company; with something more than the driver.
        expect(await line(account, {}), account).toEqual(refusal(CHECK, "entry_lines_dimensions_check"));
        expect(await line(account, { driver_id: other.driver }), account).toEqual(refusal(FOREIGN_KEY, "entry_lines_driver_fkey"));
        expect(await line(account, { driver_id: driverA, trip_id: tripA.id }), account).toEqual(refusal(CHECK, "entry_lines_dimensions_check"));
        expect(await line(account, { driver_id: driverA, truck_id: tripA.truck }), account).toEqual(refusal(CHECK, "entry_lines_dimensions_check"));
      }
    });
  });
});
