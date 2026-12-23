import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, TODAY, type Company } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { get, patchJson, postJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * Money a driver says he received (docs/spec.md, section 19): the driver writes the amount and names who handed it;
 * the one he named confirms, and only then the money is in the wallet and out of that desk.
 */
describe("money a driver says he received", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let company: Company;
  let deskId: number;
  let client: number;
  let incomeType: number;
  let names = 0;

  type Claim = { id: string; status: string; driver: { id: number }; trip: { id: number } | null; desk: { id: number } | null; currency: string; amountMinor: string; advanceId: string | null; decidedBy: string | null };
  type ToDecide = Claim & { mine: boolean; deskHoldsMinor: string; similar: Array<{ id: string; docDate: string; status: string }> };
  type Mine = { claims: Claim[]; givers: Array<{ deskId: number | null; name: string | null }> };
  type Money = { currency: string; amountMinor: string };

  const userOf = async (of: Company, role: string) => Number((await app.query<{ user_id: string }>("SELECT user_id FROM memberships WHERE company_id = $1 AND role = $2 ORDER BY user_id LIMIT 1", [of.id, role]))[0]!.user_id);
  const body = (changes: Partial<{ id: string; currency: string; amountMinor: string; deskId: number | null }> = {}) => ({ id: uuid(), currency: "USD", amountMinor: "60000", deskId: null, ...changes });
  const say = (cookie: string | undefined, sent: object) => postJson(app, "/api/me/advance-claims", sent, cookie);
  const said = async (cookie: string, changes: Parameters<typeof body>[0] = {}) => (await kit.ok<{ claim: Claim }>(await say(cookie, body(changes)), 201)).claim;
  const mine = async (cookie: string) => kit.ok<Mine>(await get(app, "/api/me/advance-claims", cookie));
  const waiting = async (cookie: string) => (await kit.ok<{ claims: ToDecide[] }>(await get(app, "/api/advance-claims", cookie))).claims;
  const ids = () => ({ advanceId: uuid(), issueDocumentId: uuid(), confirmDocumentId: uuid() });
  const confirm = (cookie: string | undefined, id: string, sent: object = ids()) => postJson(app, `/api/advance-claims/${id}/confirm`, sent, cookie);
  const reject = (cookie: string | undefined, id: string) => postJson(app, `/api/advance-claims/${id}/reject`, undefined, cookie);
  const cancel = (cookie: string | undefined, id: string) => postJson(app, `/api/me/advance-claims/${id}/cancel`, undefined, cookie);
  const walletUsd = async (cookie: string) => (await kit.myWallet(cookie)).wallet.balances.find((item) => item.currency === "USD")?.amountMinor ?? "0";
  const usd = (balances: Money[]) => balances.find((item) => item.currency === "USD")?.amountMinor ?? "0";
  const desks = async () => kit.ok<{ main: Money[]; desks: Array<{ id: number; balances: Money[] }> }>(await get(app, "/api/desks", company.owner));
  const driver = () => kit.newDriver(company, `Водитель ${++names}`);
  const documents = (companyId: number) => kit.count("documents WHERE company_id = $1", [companyId]);
  const refuse = async (sql: string, values: unknown[]) => {
    try {
      await app.query(sql, values);
      return "accepted";
    } catch (error) {
      return (error as { constraint?: string }).constraint;
    }
  };

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = closingKit(app);
    company = await kit.newCompany("Claims");
    deskId = (await kit.ok<{ desk: { id: number } }>(await postJson(app, "/api/desks", { name: "Касса оперативника", userId: await userOf(company, "office") }, company.admin), 201)).desk.id;
    client = Number((await app.query<{ id: string }>("INSERT INTO clients (company_id, name) VALUES ($1, 'Клиент') RETURNING id", [company.id]))[0]!.id);
    incomeType = Number((await app.query<{ id: string }>("SELECT id FROM income_types WHERE company_id = $1 ORDER BY id LIMIT 1", [company.id]))[0]!.id);
    await kit.ok(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: TODAY, currency: "USD", amountMinor: "500000" }, company.owner), 201);
  });

  afterAll(async () => {
    await app?.close();
  });

  it("the driver writes what he received from the owner; nothing moves until the owner confirms, and then it is in the wallet and out of the owner's desk", async () => {
    const who = await driver();
    const trip = await kit.tripOnRoad(company, who);
    expect((await mine(who.cookie)).givers).toEqual([{ deskId: null, name: null, member: null }, { deskId, name: "Касса оперативника", member: "Офис" }]);

    const before = await documents(company.id);
    const claim = await said(who.cookie);
    expect(claim).toMatchObject({ status: "pending", driver: { id: who.id }, trip: { id: trip.id }, desk: null, currency: "USD", amountMinor: "60000", advanceId: null });
    // Nothing in the journal, nothing in the wallet, nothing out of the desk.
    expect(await documents(company.id)).toBe(before);
    expect(await walletUsd(who.cookie)).toBe("0");
    expect(usd((await desks()).main)).toBe("500000");
    expect((await mine(who.cookie)).claims.map((item) => item.id)).toEqual([claim.id]);

    const shown = (await waiting(company.owner)).find((item) => item.id === claim.id)!;
    expect(shown).toMatchObject({ mine: true, deskHoldsMinor: "500000", similar: [] });
    // The admin sees and decides it as the owner does; the office does not see a record that names the owner.
    expect((await waiting(company.admin)).map((item) => item.id)).toContain(claim.id);
    expect((await waiting(company.office)).map((item) => item.id)).not.toContain(claim.id);
    expect((await confirm(company.office, claim.id)).status).toBe(404);

    const sent = ids();
    const answer = (await kit.ok<{ claim: Claim }>(await confirm(company.owner, claim.id, sent))).claim;
    expect(answer).toMatchObject({ status: "confirmed", advanceId: sent.advanceId, decidedBy: "Владелец" });
    expect(await walletUsd(who.cookie)).toBe("60000");
    expect(usd((await desks()).main)).toBe("440000");
    // An advance like any other: of this trip, confirmed, nothing left for the driver to confirm, and the confirmation is his word.
    expect(await kit.advanceOf(company, sent.advanceId)).toMatchObject({ status: "confirmed", trip: { id: trip.id }, amountMinor: "60000", issuedBy: "Владелец", confirmedBy: who.name });
    expect((await kit.myWallet(who.cookie)).advances).toEqual([]);
    expect(await waiting(company.owner)).toEqual([]);
    await kit.checkInvariant(company.id);
  });

  it("a second press writes nothing twice: the same record again, the same confirmation again", async () => {
    const who = await driver();
    const sent = body();
    const first = await kit.ok<{ claim: Claim }>(await say(who.cookie, sent), 201);
    const second = await kit.ok<{ claim: Claim }>(await say(who.cookie, sent), 200);
    expect(second.claim).toEqual(first.claim);
    // The same money typed again in a new form is refused while the first waits.
    await kit.refused(await say(who.cookie, body()), 409, "claim_exists");
    expect(await kit.count("advance_claims WHERE driver_id = $1", [who.id])).toBe(1);

    const decision = ids();
    const [one, two] = await Promise.all([confirm(company.owner, sent.id, decision), confirm(company.owner, sent.id, decision)]);
    expect([one.status, two.status]).toEqual([200, 200]);
    // And once more with other ids: it is confirmed, nothing is written.
    await kit.ok(await confirm(company.admin, sent.id));
    expect(await kit.count("advances WHERE driver_id = $1", [who.id])).toBe(1);
    expect(await walletUsd(who.cookie)).toBe("60000");
    // Another driver's id is not his to reuse.
    const other = await driver();
    await kit.refused(await say(other.cookie, sent), 409, "id_conflict");
  });

  it("a wrong amount: the driver takes the record back and writes it anew, or the owner refuses it; a decided record stays decided", async () => {
    const who = await driver();
    const wrong = await said(who.cookie, { amountMinor: "600000" });
    const stranger = await driver();
    expect((await cancel(stranger.cookie, wrong.id)).status).toBe(404);
    expect((await kit.ok<{ claim: Claim }>(await cancel(who.cookie, wrong.id))).claim.status).toBe("cancelled");
    await kit.ok(await cancel(who.cookie, wrong.id));
    await kit.refused(await confirm(company.owner, wrong.id), 409, "wrong_status");
    await kit.refused(await reject(company.owner, wrong.id), 409, "wrong_status");

    const again = await said(who.cookie, { amountMinor: "60000" });
    expect((await kit.ok<{ claim: Claim }>(await reject(company.owner, again.id))).claim).toMatchObject({ status: "rejected", decidedBy: "Владелец" });
    await kit.ok(await reject(company.owner, again.id));
    await kit.refused(await cancel(who.cookie, again.id), 409, "wrong_status");
    await kit.refused(await confirm(company.owner, again.id), 409, "wrong_status");
    expect(await walletUsd(who.cookie)).toBe("0");
    expect(await kit.count("advances WHERE driver_id = $1", [who.id])).toBe(0);
    // A refused record does not stand in the way of a new one.
    await said(who.cookie, { amountMinor: "60000" });
  });

  it("money the owner already recorded himself is not written twice", async () => {
    const who = await driver();
    await kit.tripOnRoad(company, who);
    // The owner recorded the advance the old way: the driver confirms that one, and may not write the same money himself.
    const issued = await kit.issue(company, who.id, { amountMinor: "60000" });
    await kit.refused(await say(who.cookie, body()), 409, "advance_waits");
    // Another amount is another handing over.
    const other = await said(who.cookie, { amountMinor: "25000" });
    expect((await waiting(company.owner)).find((item) => item.id === other.id)!.similar).toEqual([]);
    await kit.ok(await reject(company.owner, other.id));

    // The driver wrote first, the owner recorded the same money afterwards: the record shows the advance that looks like it.
    await kit.ok(await kit.confirm(who.cookie, issued.id, uuid(), issued.documentId), 201);
    const claim = await said(who.cookie);
    expect((await waiting(company.owner)).find((item) => item.id === claim.id)!.similar).toEqual([{ id: issued.id, docDate: TODAY, status: "confirmed" }]);
    await kit.ok(await reject(company.owner, claim.id));
    expect(await walletUsd(who.cookie)).toBe("60000");
  });

  it("from a desk of the office: its member confirms, the money leaves his desk, and he cannot hand out more than it holds", async () => {
    const who = await driver();
    const claim = await said(who.cookie, { deskId, amountMinor: "30000" });
    expect(claim.desk).toEqual({ id: deskId, name: "Касса оперативника" });
    const seen = (await waiting(company.office)).find((item) => item.id === claim.id)!;
    expect(seen).toMatchObject({ mine: true, deskHoldsMinor: "0" });
    // The owner sees it, may refuse it, and does not confirm it: the money is not his desk's.
    expect((await waiting(company.owner)).find((item) => item.id === claim.id)).toMatchObject({ mine: false });
    expect((await confirm(company.owner, claim.id)).status).toBe(403);

    await kit.refused(await confirm(company.office, claim.id), 409, "not_enough");
    expect(await walletUsd(who.cookie)).toBe("0");
    const payment = { id: uuid(), documentId: uuid(), clientId: client, incomeTypeId: incomeType, docDate: TODAY, receivedCurrency: "USD", receivedAmountMinor: "50000" };
    await kit.ok(await postJson(app, "/api/payments", payment, company.office), 201);
    // What waits to go to the owner is not the desk's to hand out.
    const transfer = uuid();
    await kit.ok(await postJson(app, "/api/desk-transfers", { id: transfer, currency: "USD", amountMinor: "25000" }, company.office), 201);
    await kit.refused(await confirm(company.office, claim.id), 409, "not_enough");
    await kit.ok(await postJson(app, `/api/desk-transfers/${transfer}/cancel`, undefined, company.office));

    const main = usd((await desks()).main);
    const sent = ids();
    await kit.ok(await confirm(company.office, claim.id, sent));
    expect(await walletUsd(who.cookie)).toBe("30000");
    const after = await desks();
    expect(usd(after.desks.find((desk) => desk.id === deskId)!.balances)).toBe("20000");
    expect(usd(after.main)).toBe(main);
    expect(await app.query("SELECT cash_desk_id::int AS desk FROM desk_documents WHERE document_id = $1", [sent.issueDocumentId])).toEqual([{ desk: deskId }]);
    await kit.checkInvariant(company.id);

    // A desk that is switched off is nobody to name; the owner refuses what was addressed to it.
    const stuck = await said(who.cookie, { deskId, amountMinor: "1000" });
    await kit.ok(await patchJson(app, `/api/desks/${deskId}`, { isActive: false }, company.admin));
    await kit.refused(await say(who.cookie, body({ deskId })), 409, "inactive");
    expect((await mine(who.cookie)).givers.map((giver) => giver.deskId)).toEqual([null]);
    await kit.ok(await reject(company.admin, stuck.id));
    await kit.ok(await patchJson(app, `/api/desks/${deskId}`, { isActive: true }, company.admin));
  });

  it("a trip is not confirmed while a record of its driver waits; once it is decided, it is", async () => {
    const who = await driver();
    const trip = await kit.tripOnRoad(company, who);
    const claim = await said(who.cookie, { amountMinor: "10000" });
    await kit.ok(await kit.closeMine(who.cookie));
    await kit.refused(await kit.confirmTripAs(company.owner, trip.id), 409, "claim_pending");
    // The record is confirmed after the driver closed: the advance is still of that trip.
    const sent = ids();
    await kit.ok(await confirm(company.owner, claim.id, sent));
    expect(await kit.advanceOf(company, sent.advanceId)).toMatchObject({ trip: { id: trip.id }, status: "confirmed" });
    await kit.ok(await kit.confirmTripAs(company.owner, trip.id));
    // With no trip on the road the record names none.
    expect((await said(who.cookie, { amountMinor: "5000" })).trip).toBeNull();
  });

  it("is the driver's and the givers' alone, and each company's own", async () => {
    const who = await driver();
    const claim = await said(who.cookie, { amountMinor: "7000" });
    for (const cookie of [company.owner, company.admin, company.office, undefined]) expect((await say(cookie, body())).status, String(cookie)).toBe(cookie ? 403 : 401);
    for (const cookie of [who.cookie, undefined]) {
      expect((await get(app, "/api/advance-claims", cookie)).status).toBe(cookie ? 403 : 401);
      expect((await confirm(cookie, claim.id)).status).toBe(cookie ? 403 : 401);
      expect((await reject(cookie, claim.id)).status).toBe(cookie ? 403 : 401);
    }
    const stranger = await kit.newCompany("Claims elsewhere");
    expect(await waiting(stranger.owner)).toEqual([]);
    expect((await confirm(stranger.owner, claim.id)).status).toBe(404);
    expect((await reject(stranger.admin, claim.id)).status).toBe(404);
    // A desk of another company is no desk.
    const theirs = await kit.newDriver(stranger, "Чужой водитель");
    expect((await say(theirs.cookie, body({ deskId }))).status).toBe(404);
    expect((await mine(theirs.cookie)).claims).toEqual([]);
    // What is not a sum, a currency of the company or a giver is refused.
    for (const bad of [{ amountMinor: "0" }, { amountMinor: "-5" }, { currency: "EUR" }, { deskId: 0 }]) expect((await say(who.cookie, body(bad as never))).status, JSON.stringify(bad)).toBe(400);
    expect((await say(who.cookie, { ...body(), tripId: 1 })).status).toBe(400);
    await kit.ok(await reject(company.owner, claim.id));
  });

  it("the database keeps a record as it was said, decided once, and never deleted", async () => {
    const who = await driver();
    const other = await driver();
    const otherTrip = await kit.tripOnRoad(company, other);
    const claim = await said(who.cookie, { amountMinor: "9000" });
    const insert = "INSERT INTO advance_claims (id, company_id, driver_id, trip_id, cash_desk_id, currency_code, amount_minor";
    expect(await refuse(`${insert}) VALUES ($1, $2, $3, NULL, NULL, 'USD', 0)`, [uuid(), company.id, who.id])).toBe("advance_claims_amount_check");
    expect(await refuse(`${insert}) VALUES ($1, $2, $3, NULL, NULL, 'EUR', 5)`, [uuid(), company.id, who.id])).toBe("advance_claims_currency_fkey");
    // A trip of another driver, and a desk and a driver of another company.
    expect(await refuse(`${insert}) VALUES ($1, $2, $3, $4, NULL, 'USD', 5)`, [uuid(), company.id, who.id, otherTrip.id])).toBe("advance_claims_trip_driver_fkey");
    const stranger = await kit.newCompany("Claims database");
    expect(await refuse(`${insert}) VALUES ($1, $2, $3, NULL, $4, 'USD', 5)`, [uuid(), stranger.id, (await kit.newDriver(stranger, "Их водитель")).id, deskId])).toBe("advance_claims_desk_fkey");
    expect(await refuse(`${insert}) VALUES ($1, $2, $3, NULL, NULL, 'USD', 5)`, [uuid(), stranger.id, who.id])).toBe("advance_claims_driver_fkey");
    expect(await refuse(`${insert}, status, decided_at) VALUES ($1, $2, $3, NULL, NULL, 'USD', 5, 'rejected', now())`, [uuid(), company.id, who.id])).toBe("advance_claims_new_check");

    expect(await refuse("UPDATE advance_claims SET amount_minor = 1 WHERE id = $1", [claim.id])).toBe("advance_claims_immutable");
    expect(await refuse("UPDATE advance_claims SET driver_id = $2 WHERE id = $1", [claim.id, other.id])).toBe("advance_claims_immutable");
    expect(await refuse("UPDATE advance_claims SET cash_desk_id = $2 WHERE id = $1", [claim.id, deskId])).toBe("advance_claims_immutable");
    expect(await refuse("UPDATE advance_claims SET status = 'rejected' WHERE id = $1", [claim.id])).toBe("advance_claims_decided_check");
    expect(await refuse("UPDATE advance_claims SET status = 'confirmed', decided_at = now() WHERE id = $1", [claim.id])).toBe("advance_claims_confirmed_check");
    expect(await refuse("DELETE FROM advance_claims WHERE id = $1", [claim.id])).toBe("advance_claims_immutable");
    expect(await refuse("TRUNCATE advance_claims", [])).not.toBe("accepted");

    await kit.ok(await reject(company.owner, claim.id));
    expect(await refuse("UPDATE advance_claims SET status = 'pending', decided_at = NULL, decided_by = NULL WHERE id = $1", [claim.id])).toBe("advance_claims_status_step");
    expect(await refuse("UPDATE advance_claims SET status = 'cancelled' WHERE id = $1", [claim.id])).toBe("advance_claims_status_step");
    // An advance is the advance of one record.
    const first = await said(who.cookie, { amountMinor: "100" });
    const second = await said(who.cookie, { amountMinor: "200" });
    const sent = ids();
    await kit.ok(await confirm(company.owner, first.id, sent));
    expect(await refuse("UPDATE advance_claims SET status = 'confirmed', decided_at = now(), advance_id = $2 WHERE id = $1", [second.id, sent.advanceId])).toBe("advance_claims_advance_key");
    // Every change is in the history.
    expect(await kit.count("audit_log WHERE company_id = $1 AND table_name = 'advance_claims' AND row_id = $2", [company.id, first.id])).toBe(2);
  });
});
