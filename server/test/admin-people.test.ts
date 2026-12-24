import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { advancesKit, NOON, type Company } from "./helpers/advances.js";
import { cookieToSend, get, patchJson, postJson, sessionSetCookie } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/** The admin's people and lists (docs/spec.md, section 32): the link of a driver's card, and what may not be switched off. */
describe("the lists of the admin", () => {
  let app: TestApp;
  let kit: ReturnType<typeof advancesKit>;
  let company: Company;
  let stranger: Company;
  let nextTelegramId = 990_000;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = advancesKit(app);
    company = await kit.newCompany("Lists");
    stranger = await kit.newCompany("Strangers");
  });
  afterAll(() => app?.close());

  type Link = { id: number; webLink: string | null; driverId: number | null; role: string; name: string };
  const askLink = (driverId: number, cookie = company.admin) => postJson(app, `/api/drivers/${driverId}/link`, undefined, cookie);
  const linkOf = async (driverId: number): Promise<Link> => (await kit.ok<{ invite: Link }>(await askLink(driverId), 201)).invite;
  const codeOf = (invite: Link) => new URL(invite.webLink!).searchParams.get("invite")!;
  const join = (telegramId: number, invite: Link) => postJson(app, "/api/auth/dev", { telegramId, invite: codeOf(invite) });
  const cardOf = async (driverId: number) => (await kit.ok<{ drivers: Array<{ id: number; userId: number | null; isActive: boolean }> }>(await get(app, "/api/drivers", company.admin))).drivers.find((card) => card.id === driverId)!;
  const switchOff = (list: string, id: number, cookie = company.admin) => patchJson(app, `/api/${list}/${id}`, { isActive: false }, cookie);
  const status = async (response: Promise<Response>) => (await response).status;

  describe("the link of a driver", () => {
    it("lets a new person in as the driver of the card, with nothing to link by hand", async () => {
      const card = await kit.newCard(company, "Шерзод Каримов");
      const link = await linkOf(card);
      expect(link).toMatchObject({ driverId: card, role: "driver", name: "Шерзод Каримов" });

      const response = await join(nextTelegramId++, link);
      expect(response.status).toBe(200);
      const me = await response.json();
      expect(me.role).toBe("driver");
      expect((await cardOf(card)).userId).toBe(me.user.id);
      expect(await kit.myDriver(cookieToSend(sessionSetCookie(response)!))).toMatchObject({ driver: { id: card } });
      expect((await join(nextTelegramId++, link)).status).not.toBe(200);
    });

    it("takes the earlier link back when a new one is made", async () => {
      const card = await kit.newCard(company, "Two links");
      const first = await linkOf(card);
      const second = await linkOf(card);
      expect((await join(nextTelegramId++, first)).status).not.toBe(200);
      expect((await join(nextTelegramId++, second)).status).toBe(200);
    });

    it("of one who changed his phone ends the old sign-in at once, and his money stays with the card", async () => {
      const driver = await kit.newDriver(company, "New phone");
      await kit.issued(company, driver);
      const link = await linkOf(driver.id);

      expect(await status(get(app, "/api/me", driver.cookie))).toBe(401);
      expect((await cardOf(driver.id)).userId).toBeNull();
      const response = await join(nextTelegramId++, link);
      expect(response.status).toBe(200);
      const cookie = cookieToSend(sessionSetCookie(response)!);
      expect((await kit.myWallet(cookie)).wallet.balances).toMatchObject([{ currency: "USD", amountMinor: "50000" }]);
      // The old account opens nothing any more.
      expect(await status(postJson(app, "/api/auth/dev", { telegramId: driver.telegramId }))).toBe(403);
    });

    it("works for the same Telegram account on a new phone", async () => {
      const driver = await kit.newDriver(company, "Same account");
      const response = await join(driver.telegramId, await linkOf(driver.id));
      expect(response.status).toBe(200);
      expect((await cardOf(driver.id)).userId).toBe(driver.userId);
    });

    it("moves a person who had another card to the card of the link", async () => {
      const old = await kit.newDriver(company, "Old card");
      await app.query("UPDATE memberships SET is_active = false WHERE company_id = $1 AND user_id = $2", [company.id, old.userId]);
      const card = await kit.newCard(company, "Right card");
      expect((await join(old.telegramId, await linkOf(card))).status).toBe(200);
      expect((await cardOf(old.id)).userId).toBeNull();
      expect((await cardOf(card)).userId).toBe(old.userId);
    });

    it("gives a driver who is in the company without a card his card, and leaves everybody else as they are", async () => {
      const cardless = await kit.member(company.id, "driver", "Cardless");
      const card = await kit.newCard(company, "Cardless");
      const link = await linkOf(card);
      const office = await kit.member(company.id, "office", "Curious");
      expect((await join(office.telegramId, link)).status).toBe(200);
      expect((await cardOf(card)).userId).toBeNull();
      expect((await join(cardless.telegramId, link)).status).toBe(200);
      expect((await cardOf(card)).userId).toBe(cardless.userId);
    });

    it("is not made for the card an admin tries the role of a driver with", async () => {
      const mine = await kit.member(company.id, "admin", "Second admin");
      await kit.ok(await postJson(app, "/api/me/role", { role: "driver" }, mine.cookie));
      const [card] = await app.query<{ id: number }>("SELECT id::int AS id FROM drivers WHERE company_id = $1 AND user_id = $2", [company.id, mine.userId]);
      await kit.refused(await askLink(card!.id), 409, "card_of_admin");
      expect(await status(get(app, "/api/me", mine.cookie))).toBe(200);
      // Switched off after the trial, the card goes and the admin stays.
      await kit.ok(await switchOff("drivers", card!.id));
      expect(await status(get(app, "/api/me", mine.cookie))).toBe(200);
    });

    it("is refused for a card that is off, for another company's card, and to anyone but the admin", async () => {
      const card = await kit.newCard(company, "Guarded");
      await kit.refused(await askLink(card, stranger.admin), 404, "not_found");
      for (const cookie of [company.owner, company.office]) await kit.refused(await askLink(card, cookie), 403, "forbidden");
      expect(await status(postJson(app, `/api/drivers/${card}/link`, undefined))).toBe(401);
      const link = await linkOf(card);
      await kit.ok(await switchOff("drivers", card));
      await kit.refused(await askLink(card), 409, "inactive");
      expect((await join(nextTelegramId++, link)).status).not.toBe(200);
    });

    it("is kept by the database: the company's own card, a driver's role, one open link", async () => {
      const card = await kit.newCard(company, "By hand");
      const foreign = await kit.newCard(stranger, "Foreign");
      const insert = "INSERT INTO invites (company_id, code, name, role, expires_at, driver_id) VALUES ($1, $2, 'X', $3, now() + interval '1 day', $4)";
      const code = () => uuid().replaceAll("-", "");
      const refusedBy = (params: unknown[]) => app.query(insert, params).then(() => "accepted", (error: { constraint?: string }) => error.constraint);
      expect(await refusedBy([company.id, code(), "driver", foreign])).toBe("invites_driver_fkey");
      expect(await refusedBy([company.id, code(), "office", card])).toBe("invites_driver_role_check");
      await app.query(insert, [company.id, code(), "driver", card]);
      expect(await refusedBy([company.id, code(), "driver", card])).toBe("invites_driver_open_key");
    });
  });

  describe("switching off", () => {
    it("refuses a driver on a trip, his truck, and both work once nothing holds them", async () => {
      const driver = await kit.newDriver(company, "On the road");
      const trip = await kit.newTrip(company, driver.id);
      await kit.refused(await switchOff("drivers", driver.id), 409, "driver_on_trip");
      await kit.refused(await switchOff("trucks", trip.truckId), 409, "truck_on_trip");
      const free = await kit.newDriver(company, "Free");
      await kit.ok(await switchOff("drivers", free.id));
    });

    it("refuses a driver with money, given or on its way, until it is handed back", async () => {
      const driver = await kit.newDriver(company, "With money");
      const advance = await kit.issue(company, driver.id);
      await kit.refused(await switchOff("drivers", driver.id), 409, "driver_has_money");
      await kit.ok(await kit.confirm(driver.cookie, advance.id), 201);
      await kit.refused(await switchOff("drivers", driver.id), 409, "driver_has_money");
      await kit.giveBack(company, driver.id, { amountMinor: "50000" });
      await kit.ok(await switchOff("drivers", driver.id));
    });

    it("ends the sign-in of the driver, and gives it back when he is switched on", async () => {
      const driver = await kit.newDriver(company, "Off and on");
      await kit.ok(await switchOff("drivers", driver.id));
      expect(await status(get(app, "/api/me", driver.cookie))).toBe(401);
      expect(await status(postJson(app, "/api/auth/dev", { telegramId: driver.telegramId }))).toBe(403);
      await kit.ok(await patchJson(app, `/api/drivers/${driver.id}`, { isActive: true }, company.admin));
      expect(await status(postJson(app, "/api/auth/dev", { telegramId: driver.telegramId }))).toBe(200);
    });

    it("refuses a client who owes", async () => {
      const client = (await kit.ok<{ client: { id: number } }>(await postJson(app, "/api/clients", { name: "Стройкомплект" }, company.admin), 201)).client.id;
      await kit.ok(await postJson(app, "/api/opening/debts", { id: uuid(), documentId: uuid(), clientId: client, docDate: "2026-11-26", loadDate: "2026-11-20", currency: "USD", amountMinor: "10000" }, company.admin), 201);
      await kit.refused(await switchOff("clients", client), 409, "has_debt");
      // Everything else about him still changes.
      await kit.ok(await patchJson(app, `/api/clients/${client}`, { phone: "+998901112233" }, company.admin));
    });

    it("refuses a supplier we owe", async () => {
      const supplier = (await kit.ok<{ supplier: { id: number } }>(await postJson(app, "/api/suppliers", { name: "Водий" }, company.admin), 201)).supplier.id;
      await kit.ok(await postJson(app, "/api/tank/arrivals", { id: uuid(), day: "2026-11-26", supplierId: supplier, litersMilli: "100000", currency: "USD", amountMinor: "8000", onCredit: true, checked: true }, company.admin));
      await kit.refused(await switchOff("suppliers", supplier), 409, "has_debt");
    });
  });

  describe("GET /api/admin/overview", () => {
    type Overview = { lists: Record<string, number>; startedOn: string | null; todo: { trips: number; requests: number; transfers: number; receipts: number } };
    const read = async (one: Company) => kit.ok<Overview>(await get(app, "/api/admin/overview", one.admin));

    it("counts the rows in use of this company alone, and what stands before the closing", async () => {
      const fresh = await kit.newCompany("Counted");
      const before = await read(fresh);
      expect(before).toMatchObject({ lists: { people: 3, withoutLogin: 0, trucks: 0, points: 0, clients: 0, suppliers: 0 }, startedOn: null, todo: { trips: 0, requests: 0, transfers: 0, receipts: 0 } });
      const driver = await kit.newDriver(fresh, "Counted driver");
      await kit.newCard(fresh, "No login");
      await kit.newTrip(fresh, driver.id);
      await kit.issue(fresh, driver.id);
      expect(await read(fresh)).toMatchObject({ lists: { people: 5, withoutLogin: 1, trucks: 1 }, todo: { trips: 0, receipts: 1 } });
    });

    it("is the admin's alone", async () => {
      for (const cookie of [company.owner, company.office]) await kit.refused(await get(app, "/api/admin/overview", cookie), 403, "forbidden");
      expect(await status(get(app, "/api/admin/overview"))).toBe(401);
    });
  });
});
