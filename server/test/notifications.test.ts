import { Writable } from "node:stream";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Company } from "./helpers/advances.js";
import { deliver, update } from "./helpers/bot.js";
import { get, patchJson, postJson, putJson } from "./helpers/http.js";
import { committedLoad, uuid } from "./helpers/journal.js";
import { NOON, TODAY, mirrorsKit, type Person } from "./helpers/mirrors.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";
import { dailyCheckDue, hourIn } from "../src/notifications.js";

/**
 * Notifications to the owner: the bot writes to every owner privately about a trip its driver closed, a wallet that
 * went below zero, and a load a client has not paid in time. Telegram is a stub; the worker of the queue is turned
 * by hand, and the daily check is run by its route or by a clock the test moves.
 */
describe("notifications to the owner", () => {
  let app: TestApp;
  let kit: ReturnType<typeof mirrorsKit>;
  let pool: pg.Pool;

  beforeAll(async () => {
    app = await startTestApp({ telegramBotUsername: "safar_test_bot" });
    app.setNow(NOON);
    kit = mirrorsKit(app);
    pool = new pg.Pool({ connectionString: app.databaseUrl, max: 2 });
    pool.on("error", () => {});
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  beforeEach(async () => {
    app.telegram.reset();
    app.telegram.down(false);
    app.setNow(NOON);
    await app.query("UPDATE notifications SET status = 'failed', error = 'obsolete' WHERE status = 'pending'");
  });

  /** A company with two owners the bot knows by their Telegram accounts. */
  const withOwners = async (name: string): Promise<{ company: Company; first: Person; second: Person }> => {
    const company = await kit.newCompany(name);
    const second = await kit.member(company.id, "owner", "Второй владелец");
    return { company, first: { userId: company.ownerUserId, telegramId: await kit.telegramIdOf(company.ownerUserId), cookie: company.owner }, second };
  };
  const told = async (company: Company, kind?: string) => (await kit.notifications(company.id)).filter((row) => row.error !== "obsolete" && (kind === undefined || row.kind === kind));
  const check = async (company: Company, cookie = company.owner): Promise<number> => (await kit.ok<{ written: number }>(await postJson(app, "/api/notifications/overdue-check", {}, cookie))).written;
  const setSwitches = (cookie: string | undefined, settings: object) => putJson(app, "/api/notifications/settings", settings, cookie);
  const ALL_ON = { tripClosed: true, walletOverdrawn: true, paymentOverdue: true };

  describe("a trip its driver closed", () => {
    it("is told to every owner, once, at once: the trip, the truck and the driver, with a button that opens the trip", async () => {
      const { company, first, second } = await withOwners("Closed");
      const driver = await kit.onRoad(company, "Алишер");

      await kit.ok(await kit.closeMine(driver.cookie));
      // Written with the closing, in its transaction; nothing sent yet.
      expect((await told(company)).map((row) => [row.user_id, row.kind, row.status, row.trip_id])).toEqual([
        [first.userId, "trip_closed", "pending", String(driver.tripId)],
        [second.userId, "trip_closed", "pending", String(driver.tripId)],
      ]);
      expect(app.telegram.messages).toEqual([]);

      expect(await app.outbox.tick()).toMatchObject({ notified: 2 });
      for (const owner of [first, second]) {
        const [message] = kit.privateTo(owner.telegramId);
        expect(message!.text.split("\n")).toEqual([`Рейс №${driver.tripNumber} закрыт водителем и ждёт подтверждения.`, `Фура: ${driver.plate}`, "Водитель: Алишер"]);
        expect(message!.button).toEqual({ text: "Открыть рейс", url: `https://t.me/safar_test_bot?startapp=trip-${driver.tripId}` });
      }
      expect((await told(company)).map((row) => row.status)).toEqual(["sent", "sent"]);
      // Nothing more is sent, whatever is turned.
      app.telegram.reset();
      expect(await app.outbox.tick()).toMatchObject({ notified: 0 });
      expect(app.telegram.messages).toEqual([]);
      // The admin, the office and the driver himself are told nothing.
      expect(new Set((await told(company)).map((row) => row.user_id))).toEqual(new Set([first.userId, second.userId]));
    });

    it("is told in the language of each owner, and not to the owner who closed the trip himself", async () => {
      const { company, first, second } = await withOwners("Closed uz");
      await kit.ok(await patchJson(app, "/api/me", { lang: "uz" }, second.cookie));
      const driver = await kit.onRoad(company, "Sardor");
      // The first owner closes the trip for the driver: he knows.
      await kit.ok(await kit.closeFor(first.cookie, driver.tripId));
      await app.outbox.tick();
      expect(kit.privateTo(first.telegramId)).toEqual([]);
      const [message] = kit.privateTo(second.telegramId);
      expect(message!.text.split("\n")).toEqual([`№${driver.tripNumber} reysni haydovchi yopdi, u tasdiqlashni kutmoqda.`, `Fura: ${driver.plate}`, "Haydovchi: Sardor"]);
      expect(message!.button!.text).toBe("Reysni ochish");
      // Closed again by the same request (its answer was lost): nobody is told twice.
      await kit.ok(await kit.closeFor(first.cookie, driver.tripId));
      expect(await told(company)).toHaveLength(1);
    });

    it("writes nothing when the closing is refused", async () => {
      const { company } = await withOwners("Closed refused");
      const driver = await kit.onRoad(company, "Отказ");
      await kit.refused(await kit.closeMine(driver.cookie, 5), 409, "odometer_below_start");
      expect(await told(company)).toEqual([]);
    });
  });

  describe("a wallet that went below zero", () => {
    it("is told once for the document that did it, with the driver and what the wallet is worth; a minus in one currency with a wallet worth more than nothing does not count", async () => {
      const { company, first, second } = await withOwners("Overdrawn");
      const driver = await kit.onRoad(company, "Алишер");
      const food = await kit.categoryId(company, "Питание");
      await kit.issued(company, driver, { tripId: driver.tripId, amountMinor: "10000" });

      // He holds 100.00 dollars and spends 500 000.00 sums he does not have (39.06 dollars): a minus in sums, a wallet worth 60.94.
      const sums = await kit.spend(driver, food, { currency: "UZS", amountMinor: "50000000" });
      const wallet = await kit.myWallet(driver.cookie);
      expect(wallet.wallet).toMatchObject({ netUsdMinor: "6094", overdrawn: false });
      expect(wallet.wallet.balances.find((balance) => balance.currency === "UZS")).toMatchObject({ negative: true });
      expect(await told(company)).toEqual([]);

      // 80.00 dollars more: the wallet is worth -19.06.
      const over = await kit.spend(driver, food, { amountMinor: "8000" });
      expect((await kit.myWallet(driver.cookie)).wallet).toMatchObject({ netUsdMinor: "-1906", overdrawn: true });
      expect((await told(company)).map((row) => [row.user_id, row.kind, row.document_id])).toEqual([
        [first.userId, "wallet_overdrawn", over.documentId],
        [second.userId, "wallet_overdrawn", over.documentId],
      ]);

      await app.outbox.tick();
      const [message] = kit.privateTo(first.telegramId);
      expect(message!.text.split("\n")).toEqual(["Перерасход у водителя Алишер: в кошельке -19.06 USD.", "После операции: Расход водителя, 80.00 USD, Питание"]);
      expect(message!.button).toEqual({ text: "Открыть водителя", url: `https://t.me/safar_test_bot?startapp=driver-${driver.id}` });
      expect(kit.privateTo(second.telegramId)).toHaveLength(1);
      expect(sums.documentId).not.toBe(over.documentId);
    });

    it("is told again for a later document that takes the wallet lower, and not for one that raises it", async () => {
      const { company, first } = await withOwners("Overdrawn again");
      const driver = await kit.onRoad(company, "Дальше");
      const food = await kit.categoryId(company, "Питание");
      await kit.issued(company, driver, { tripId: driver.tripId, amountMinor: "1000" });
      const one = await kit.spend(driver, food, { amountMinor: "1500" });
      const two = await kit.spend(driver, food, { amountMinor: "200" });
      expect((await told(company)).filter((row) => row.user_id === first.userId).map((row) => row.document_id)).toEqual([one.documentId, two.documentId]);

      // A second advance of 3.00 confirmed: the wallet is still below zero (-4.00), and nobody is told of that.
      await kit.issued(company, driver, { tripId: driver.tripId, amountMinor: "300" });
      // The second expense cancelled: the wallet goes up.
      await kit.ok(await kit.cancelExpense(driver.cookie, two.id, two.documentId));
      expect(await told(company)).toHaveLength(4);

      await app.outbox.tick();
      // Each message says what the wallet was worth right after its own document.
      expect(kit.privateTo(first.telegramId).map((message) => message.text.split("\n")[0])).toEqual(["Перерасход у водителя Дальше: в кошельке -5.00 USD.", "Перерасход у водителя Дальше: в кошельке -7.00 USD."]);
    });

    it("weighs a correction as one step: corrected down it tells nobody, corrected up it tells of the new version", async () => {
      const { company, first } = await withOwners("Overdrawn corrected");
      const driver = await kit.onRoad(company, "Правка");
      const food = await kit.categoryId(company, "Питание");
      await kit.issued(company, driver, { tripId: driver.tripId, amountMinor: "10000" });
      const expense = await kit.spend(driver, food, { amountMinor: "15000" });
      expect(await told(company)).toHaveLength(2);

      // Down to 120.00: still below zero (-20.00), but the wallet went up.
      const down = kit.expenseEdit(expense, { amountMinor: "12000" });
      await kit.ok(await kit.putExpense(driver.cookie, expense.id, down));
      expect(await told(company)).toHaveLength(2);
      // Up to 200.00: -100.00, and the new version is what did it.
      const up = { ...down, documentId: uuid(), currentDocumentId: down.documentId, amountMinor: "20000" };
      await kit.ok(await kit.putExpense(driver.cookie, expense.id, up));
      const rows = (await told(company)).filter((row) => row.user_id === first.userId);
      expect(rows.map((row) => row.document_id)).toEqual([expense.documentId, up.documentId]);
      // The same correction sent again (its answer was lost) tells nobody again.
      await kit.ok(await kit.putExpense(driver.cookie, expense.id, up));
      expect(await told(company)).toHaveLength(4);
      await app.outbox.tick();
      expect(kit.privateTo(first.telegramId).at(-1)!.text).toContain("в кошельке -100.00 USD");
    });

    it("comes from every form that takes money out of a wallet: an exchange, an offset of a salary, a return, a confirmation taken back", async () => {
      const { company, first, second } = await withOwners("Overdrawn forms");
      const driver = await kit.onRoad(company, "Формы");
      const kinds = async () => (await told(company)).filter((row) => row.user_id === second.userId).length;

      // An exchange at a bad rate: the 100.00 dollars he holds for 5 000.00 roubles, worth 52.63. Still above zero.
      const advance = await kit.issued(company, driver, { tripId: driver.tripId, amountMinor: "10000" });
      const exchange = await kit.exchange(driver, { fromAmountMinor: "10000", toAmountMinor: "500000" });
      expect(await kinds()).toBe(0);
      // A return of 60.00 dollars he does not hold: the wallet is worth 52.63 - 60.00.
      const back = await kit.giveBack(company, driver.id, { amountMinor: "6000" });
      expect(await kinds()).toBe(1);
      // An offset of a salary with the wallet, by the first owner: the second owner is told, the first did it himself.
      const offset = await kit.offset(company, driver.id, { amountMinor: "1000" });
      expect((await told(company)).filter((row) => row.document_id === offset.documentId).map((row) => row.user_id)).toEqual([second.userId]);
      // The admin takes the confirmation of the advance back: 100.00 dollars leave the wallet again.
      await kit.ok(await kit.unconfirm(company.admin, advance.id));
      const rows = (await told(company)).filter((row) => row.user_id === second.userId);
      expect(rows).toHaveLength(3);
      expect(rows.map((row) => row.document_id).slice(0, 2)).toEqual([back.documentId, offset.documentId]);

      await app.outbox.tick();
      const texts = kit.privateTo(second.telegramId).map((message) => message.text);
      expect(texts[0]).toContain("После операции: Возврат в кассу от водителя, 60.00 USD");
      expect(texts[1]).toContain("После операции: Зарплата зачтена из кошелька, 10.00 USD");
      expect(texts[2]).toContain("После операции: Отменено: Аванс подтверждён водителем, 100.00 USD");
      expect(texts[2]).toContain("в кошельке -117.37 USD");
      expect((await told(company)).some((row) => row.document_id === exchange.documentId)).toBe(false);
      // The first owner did the return and the offset himself: he is told only of what the admin did.
      expect(kit.privateTo(first.telegramId)).toHaveLength(1);
    });

    it("says what the screens say: the figure is the wallet's worth at today's reference rates", async () => {
      const { company, first } = await withOwners("Overdrawn rate");
      const driver = await kit.onRoad(company, "Курс");
      const food = await kit.categoryId(company, "Питание");
      // 1 250 000.00 sums handed on the 20th at 12 500 (100.00 dollars); today the rate is 12 800: worth 97.66.
      await kit.issued(company, driver, { tripId: driver.tripId, currency: "UZS", amountMinor: "125000000", docDate: "2026-11-20" });
      // 98.00 dollars spent: by the journal 100.00 - 98.00 is above zero, by today's rates 97.66 - 98.00 is below.
      await kit.spend(driver, food, { amountMinor: "9800" });
      const wallet = (await kit.myWallet(driver.cookie)).wallet;
      expect(wallet).toMatchObject({ netUsdMinor: "-34", carryingUsdMinor: "200", overdrawn: true });
      expect((await told(company)).filter((row) => row.user_id === first.userId)).toHaveLength(1);
      await app.outbox.tick();
      expect(kit.privateTo(first.telegramId)[0]!.text).toContain("в кошельке -0.34 USD");
    });
  });

  describe("a notification that cannot be written", () => {
    it("never costs the entry: the expense is posted whole and the trip is closed, without the notification, and nothing is left half done", async () => {
      // A database of its own: the fault is put into the table itself.
      const faulty = await startTestApp({ telegramBotUsername: "safar_test_bot" });
      const warnings: Array<{ code?: string; message: string }> = [];
      const heard = (warning: Error & { code?: string }) => warnings.push({ code: warning.code, message: warning.message });
      process.on("warning", heard);
      try {
        faulty.setNow(NOON);
        const own = mirrorsKit(faulty);
        const company = await own.newCompany("Faulty");
        const driver = await own.onRoad(company, "Надёжный");
        const food = await own.categoryId(company, "Питание");
        await own.issued(company, driver, { tripId: driver.tripId, amountMinor: "1000" });
        // Whatever goes wrong with a notification, here in its bluntest form: the table takes no row.
        await faulty.query("CREATE FUNCTION notifications_broken() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'the notifications are broken'; END $$");
        await faulty.query("CREATE TRIGGER notifications_broken BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION notifications_broken()");

        // 15.00 dollars out of a wallet that holds 10.00: the owners would be told. The expense is recorded all the same.
        const expense = await own.spend(driver, food, { amountMinor: "1500" });
        expect((await own.myWallet(driver.cookie)).wallet).toMatchObject({ netUsdMinor: "-500", overdrawn: true });
        const lines = await faulty.query<{ usd: string }>("SELECT sum(usd_minor)::text AS usd FROM entry_lines WHERE document_id = $1", [expense.documentId]);
        expect(lines).toEqual([{ usd: "0" }]);
        expect(await faulty.query("SELECT status FROM outbox_messages WHERE document_id = $1 ORDER BY id", [expense.documentId])).toHaveLength(2);
        // A correction and a cancellation, which weigh the wallet too.
        const up = own.expenseEdit(expense, { amountMinor: "2500" });
        await own.ok(await own.putExpense(driver.cookie, expense.id, up));
        const second = await own.spend(driver, food, { amountMinor: "300" });
        await own.ok(await own.cancelExpense(driver.cookie, second.id, second.documentId));
        // The trip is closed, and the mirrors are told of it.
        await own.ok(await own.closeMine(driver.cookie));
        expect((await own.tripRow(driver.tripId)).status).toBe("closed_by_driver");
        expect(await faulty.query("SELECT 1 FROM outbox_messages WHERE trip_id = $1 AND event = 'trip_closed'", [driver.tripId])).toHaveLength(2);

        expect(await own.notifications(company.id)).toEqual([]);
        expect(await own.journalSum(company.id)).toBe("0");
        // Said where the person who runs the server reads it, with what was wrong and nothing of the entry.
        await new Promise((resolve) => setImmediate(resolve));
        expect(warnings.filter((warning) => warning.code === "SAFAR_NOTIFY").map((warning) => warning.message.replace(/\(.*?\)/, "()"))).toEqual(Array.from({ length: 4 }, () => "A notification () could not be written; the entry it is about was recorded without it: the notifications are broken"));

        // The fault repaired: the next entry tells the owners as always.
        await faulty.query("DROP TRIGGER notifications_broken ON notifications");
        const third = await own.newDriver(company, "Следующий");
        const trip = await own.tripOnRoad(company, third);
        await own.ok(await own.closeMine(third.cookie));
        expect((await own.notifications(company.id)).map((row) => [row.kind, row.trip_id])).toEqual([["trip_closed", String(trip.id)]]);
      } finally {
        process.off("warning", heard);
        await faulty.close();
      }
    });
  });

  describe("a load a client has not paid in time", () => {
    const BEFORE_MIDNIGHT = new Date("2026-11-26T18:59:59Z");
    const MIDNIGHT = new Date("2026-11-26T19:00:00Z");

    it("is overdue from the first moment of the day after the limit, by the calendar of Tashkent", async () => {
      const { company, first, second } = await withOwners("Overdue edge");
      const driver = await kit.onRoad(company, "Срок");
      // 30 days to pay (the default): a load of the 27th of October is 30 days old on the 26th of November.
      const loadId = await kit.newLoad(company, driver.tripId, { loadDate: "2026-10-27", amountMinor: "150000" });
      const load = (await app.query<{ client_id: number; name: string }>("SELECT l.client_id::int AS client_id, c.name FROM loads l JOIN clients c ON c.id = l.client_id WHERE l.id = $1", [loadId]))[0]!;
      expect(await check(company)).toBe(0);
      app.setNow(BEFORE_MIDNIGHT);
      expect(await check(company)).toBe(0);
      // Midnight in Tashkent: the 27th of November, the 31st day.
      app.setNow(MIDNIGHT);
      expect(await check(company)).toBe(2);
      expect((await told(company)).map((row) => [row.user_id, row.kind, row.load_id, row.status])).toEqual([
        [first.userId, "payment_overdue", loadId, "pending"],
        [second.userId, "payment_overdue", loadId, "pending"],
      ]);
      await app.outbox.tick();
      const [message] = kit.privateTo(first.telegramId);
      expect(message!.text.split("\n")).toEqual([`Клиент «${load.name}» не оплатил груз дольше 30 дн.`, `Груз от 27.10.2026, рейс №${driver.tripNumber}`, "Остаток: 1 500.00 USD из 1 500.00 USD", "Дней с даты груза: 31"]);
      expect(message!.button).toEqual({ text: "Открыть клиента", url: `https://t.me/safar_test_bot?startapp=client-${load.client_id}` });
      // What the page of debts says of the same load on the same day.
      const debts = await kit.ok<{ debts: Array<{ client: { id: number }; overdue: boolean; oldestDays: number }> }>(await get(app, "/api/clients/debts", company.owner));
      expect(debts.debts.find((debt) => debt.client.id === load.client_id)).toMatchObject({ overdue: true, oldestDays: 31 });
    });

    it("is told once per load: the check run again, the next day and after a restart writes nothing more", async () => {
      const { company } = await withOwners("Overdue once");
      const driver = await kit.onRoad(company, "Повтор");
      await kit.newLoad(company, driver.tripId, { loadDate: "2026-10-01" });
      expect(await check(company)).toBe(2);
      expect(await check(company)).toBe(0);
      expect(await check(company, company.admin)).toBe(0);
      await app.outbox.tick();
      app.setNow(new Date("2026-11-27T07:00:00Z"));
      expect(await check(company)).toBe(0);
      // A new process over the same database: it remembers nothing, and the database remembers everything.
      const restarted = await startTestApp({ databaseUrl: app.databaseUrl });
      try {
        restarted.setNow(new Date("2026-11-28T07:00:00Z"));
        expect((await kit.ok<{ written: number }>(await postJson(restarted, "/api/notifications/overdue-check", {}, company.owner))).written).toBe(0);
      } finally {
        await restarted.close();
      }
      expect(await told(company)).toHaveLength(2);
      // A second load that becomes overdue later is told of on its own.
      await kit.newLoad(company, driver.tripId, { loadDate: "2026-10-20" });
      expect(await check(company)).toBe(2);
    });

    it("counts any unpaid remainder, and nothing that is paid in full, cancelled or not yet late", async () => {
      const { company, first } = await withOwners("Overdue which");
      const driver = await kit.onRoad(company, "Разные");
      const ids: Record<string, string> = {};
      for (const [name, amount, day] of [["unpaid", "100000", "2026-10-01"], ["partly", "100000", "2026-10-02"], ["paid", "100000", "2026-10-03"], ["cancelled", "100000", "2026-10-04"], ["fresh", "100000", "2026-11-20"]] as const) {
        ids[name] = await kit.newLoad(company, driver.tripId, { loadDate: day, amountMinor: amount });
      }
      const clientOf = async (loadId: string) => (await app.query<{ client: number }>("SELECT client_id::int AS client FROM loads WHERE id = $1", [loadId]))[0]!.client;
      // All but one cent of one load, and all of another.
      await kit.pay(company, await clientOf(ids.partly!), { receivedAmountMinor: "99999" });
      await kit.pay(company, await clientOf(ids.paid!), { receivedAmountMinor: "100000" });
      await kit.ok(await postJson(app, `/api/loads/${ids.cancelled}/cancel`, undefined, company.owner));

      expect(await check(company)).toBe(4);
      const loads = new Set((await told(company)).map((row) => row.load_id));
      expect(loads).toEqual(new Set([ids.unpaid, ids.partly]));
      await app.outbox.tick();
      expect(kit.privateTo(first.telegramId).map((message) => message.text.split("\n")[2])).toEqual(["Остаток: 1 000.00 USD из 1 000.00 USD", "Остаток: 0.01 USD из 1 000.00 USD"]);
    });

    it("counts a debt of the day the books began like any other load", async () => {
      const { company, first } = await withOwners("Overdue opening");
      const clientId = await kit.newClient(company, "Старый должник");
      const opening = await committedLoad(pool, company.id, { tripId: null, clientId, day: "2026-10-01", amount: 70000 });
      expect(await check(company)).toBe(2);
      expect((await told(company)).map((row) => row.load_id)).toEqual([opening.id, opening.id]);
      await app.outbox.tick();
      expect(kit.privateTo(first.telegramId)[0]!.text.split("\n")).toEqual(["Клиент «Старый должник» не оплатил груз дольше 30 дн.", "Начальный долг от 01.10.2026", "Остаток: 700.00 USD из 700.00 USD", "Дней с даты груза: 56"]);
    });

    it("goes by the limit of the company, and tells nothing of a load that was paid before the message could be sent", async () => {
      const { company, first } = await withOwners("Overdue limit");
      const driver = await kit.onRoad(company, "Лимит");
      const loadId = await kit.newLoad(company, driver.tripId, { loadDate: "2026-11-20" });
      expect(await check(company)).toBe(0);
      // Five days to pay: the load of the 20th is late on the 26th.
      expect((await kit.ok<{ settings: { paymentDueDays: number } }>(await patchJson(app, "/api/company-settings", { paymentDueDays: 5 }, company.admin))).settings.paymentDueDays).toBe(5);
      expect(await check(company)).toBe(2);
      // The client pays before the worker turns.
      const clientId = (await app.query<{ client: number }>("SELECT client_id::int AS client FROM loads WHERE id = $1", [loadId]))[0]!.client;
      await kit.pay(company, clientId, { receivedAmountMinor: "100000" });
      await app.outbox.tick();
      expect(kit.privateTo(first.telegramId)).toEqual([]);
      expect((await kit.notifications(company.id)).map((row) => [row.status, row.error])).toEqual([
        ["failed", "obsolete"],
        ["failed", "obsolete"],
      ]);
      // And the admin is not shown it as a failure.
      const status = await kit.ok<{ notifications: { failed: number; pending: number } }>(await get(app, "/api/mirrors/status", company.admin));
      expect(status.notifications).toMatchObject({ failed: 0, pending: 0 });
    });

    it("checks every company from the timer, from the hour of the business time zone on, once a day", async () => {
      expect(hourIn(new Date("2026-11-27T03:59:59Z"), "Asia/Tashkent")).toBe(8);
      expect(hourIn(new Date("2026-11-27T04:00:00Z"), "Asia/Tashkent")).toBe(9);
      expect(hourIn(new Date("2026-11-26T19:00:00Z"), "Asia/Tashkent")).toBe(0);
      expect(dailyCheckDue(new Date("2026-11-27T03:59:59Z"), "Asia/Tashkent", 9, null)).toBe(false);
      expect(dailyCheckDue(new Date("2026-11-27T04:00:00Z"), "Asia/Tashkent", 9, null)).toBe(true);
      expect(dailyCheckDue(new Date("2026-11-27T10:00:00Z"), "Asia/Tashkent", 9, "2026-11-27")).toBe(false);
      expect(dailyCheckDue(new Date("2026-11-28T04:00:00Z"), "Asia/Tashkent", 9, "2026-11-27")).toBe(true);
      expect(dailyCheckDue(new Date("2026-11-27T04:00:00Z"), "UTC", 9, null)).toBe(false);

      const timed = await startTestApp({ databaseUrl: app.databaseUrl, dailyNotifications: { everyMs: 15 }, notifyHour: 9 });
      try {
        // 08:59 in Tashkent on the 27th: the timer runs and does nothing.
        timed.setNow(new Date("2026-11-27T03:59:00Z"));
        const { company } = await withOwners("Overdue timer");
        const driver = await kit.onRoad(company, "Таймер");
        await kit.newLoad(company, driver.tripId, { loadDate: "2026-10-01" });
        await new Promise((resolve) => setTimeout(resolve, 120));
        expect(await told(company)).toEqual([]);
        // 09:00: the next look at the clock runs the check, for every company.
        timed.setNow(new Date("2026-11-27T04:00:00Z"));
        const until = Date.now() + 5_000;
        while ((await told(company)).length === 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
        expect(await told(company, "payment_overdue")).toHaveLength(2);
        // Nothing is sent by a timer that was not asked for: the rows wait for the worker.
        expect((await told(company)).every((row) => row.status === "pending")).toBe(true);
      } finally {
        await timed.close();
      }
    });
  });

  describe("the switches of an owner", () => {
    it("are all on until he says otherwise, are his alone, and a kind that is off writes nothing for him", async () => {
      const { company, first, second } = await withOwners("Switches");
      expect(await kit.ok(await get(app, "/api/notifications/settings", first.cookie))).toEqual({ settings: ALL_ON, botLink: "https://t.me/safar_test_bot" });
      expect(await kit.count("notification_settings WHERE company_id = $1", [company.id])).toBe(0);

      expect(await kit.ok(await setSwitches(first.cookie, { tripClosed: false, walletOverdrawn: true, paymentOverdue: false }))).toMatchObject({ settings: { tripClosed: false, walletOverdrawn: true, paymentOverdue: false } });
      expect((await kit.ok<{ settings: object }>(await get(app, "/api/notifications/settings", second.cookie))).settings).toEqual(ALL_ON);
      // The history keeps the change, in his name.
      const audit = await app.query<{ user_id: number; after: { trip_closed: boolean } }>("SELECT user_id::int AS user_id, after FROM audit_log WHERE company_id = $1 AND table_name = 'notification_settings' ORDER BY id", [company.id]);
      expect(audit).toMatchObject([{ user_id: first.userId, after: { trip_closed: false, wallet_overdrawn: true, payment_overdue: false } }]);

      const driver = await kit.onRoad(company, "Тихий");
      const food = await kit.categoryId(company, "Питание");
      await kit.newLoad(company, driver.tripId, { loadDate: "2026-10-01" });
      await kit.issued(company, driver, { tripId: driver.tripId, amountMinor: "1000" });
      await kit.spend(driver, food, { amountMinor: "1500" });
      await kit.ok(await kit.closeMine(driver.cookie));
      await check(company);
      const rows = await told(company);
      expect(rows.filter((row) => row.user_id === first.userId).map((row) => row.kind)).toEqual(["wallet_overdrawn"]);
      expect(rows.filter((row) => row.user_id === second.userId).map((row) => row.kind)).toEqual(["wallet_overdrawn", "trip_closed", "payment_overdue"]);

      // Switched on again: the next check tells him of the load he was not told of.
      await kit.ok(await setSwitches(first.cookie, ALL_ON));
      expect(await check(company)).toBe(1);
      expect(await kit.count("notification_settings WHERE company_id = $1", [company.id])).toBe(1);
    });

    it("belong to an owner: the admin, the office and a driver get 403, nobody at all 401, and a body that is not three switches is a bad request", async () => {
      const { company, first } = await withOwners("Switch rights");
      const driver = await kit.newDriver(company, "Чужой");
      for (const cookie of [company.admin, company.office, driver.cookie]) {
        await kit.refused(await get(app, "/api/notifications/settings", cookie), 403, "forbidden");
        await kit.refused(await setSwitches(cookie, ALL_ON), 403, "forbidden");
      }
      await kit.refused(await get(app, "/api/notifications/settings"), 401, "unauthorized");
      await kit.refused(await setSwitches(undefined, ALL_ON), 401, "unauthorized");
      for (const body of [{}, { tripClosed: false }, { ...ALL_ON, tripClosed: "no" }, { ...ALL_ON, extra: true }]) await kit.refused(await setSwitches(first.cookie, body), 400, "bad_request");
      // The check on demand: the owner and the admin; not the office, not a driver.
      for (const cookie of [company.office, driver.cookie]) await kit.refused(await postJson(app, "/api/notifications/overdue-check", {}, cookie), 403, "forbidden");
      await kit.refused(await postJson(app, "/api/notifications/overdue-check", {}), 401, "unauthorized");
      expect(await kit.count("notification_settings WHERE company_id = $1", [company.id])).toBe(0);
    });

    it("keeps the notifications of one company from the owners of another", async () => {
      const [mine, theirs] = [await withOwners("Mine"), await withOwners("Theirs")];
      const driver = await kit.onRoad(theirs.company, "Чужой рейс");
      await kit.newLoad(theirs.company, driver.tripId, { loadDate: "2026-10-01" });
      await kit.ok(await kit.closeMine(driver.cookie));
      // The check of my company finds nothing of theirs; theirs tells nobody of mine.
      expect(await check(mine.company)).toBe(0);
      expect(await check(theirs.company)).toBe(2);
      expect(await told(mine.company)).toEqual([]);
      await app.outbox.tick();
      expect(kit.privateTo(mine.first.telegramId)).toEqual([]);
      expect(kit.privateTo(mine.second.telegramId)).toEqual([]);
      expect(kit.privateTo(theirs.first.telegramId)).toHaveLength(2);
    });
  });

  describe("delivery", () => {
    it("an owner who has not started the bot is marked so, shown to the admin, and gets what he missed when he starts it", async () => {
      const { company, first, second } = await withOwners("Not started");
      const driver = await kit.onRoad(company, "Старт");
      app.telegram.notStarted(second.telegramId);
      await kit.ok(await kit.closeMine(driver.cookie));
      expect(await app.outbox.tick()).toMatchObject({ notified: 1 });
      expect((await told(company)).map((row) => [row.user_id, row.status, row.error, row.attempts])).toEqual([
        [first.userId, "sent", null, 1],
        [second.userId, "failed", "forbidden", 1],
      ]);
      // Not tried again by itself, however long it takes.
      app.setNow(new Date(NOON.getTime() + 24 * 3_600_000));
      app.telegram.reset();
      await app.outbox.tick();
      expect(app.telegram.calls).toEqual([]);
      const status = await kit.ok<{ notifications: { notStarted: string[]; failed: number; pending: number; lastSuccessAt: string } }>(await get(app, "/api/mirrors/status", company.admin));
      expect(status.notifications).toMatchObject({ notStarted: ["Второй владелец"], failed: 1, pending: 0, lastSuccessAt: NOON.toISOString() });

      // He opens the chat with the bot and presses Start.
      app.telegram.notStarted(second.telegramId, false);
      expect((await deliver(app, update({ from: second.telegramId }, { text: "/start" }))).status).toBe(200);
      await app.outbox.tick();
      const got = kit.privateTo(second.telegramId).map((message) => message.text);
      expect(got.some((text) => text.includes(`Рейс №${driver.tripNumber} закрыт водителем`))).toBe(true);
      expect((await told(company)).map((row) => row.status)).toEqual(["sent", "sent"]);
      expect((await kit.ok<{ notifications: { notStarted: string[] } }>(await get(app, "/api/mirrors/status", company.admin))).notifications.notStarted).toEqual([]);
    });

    it("sends a backlog for one person five at once and then one a second, and after a 429 writes to nobody until the time Telegram asks for has passed", async () => {
      // An app with the pacing of a real server: the others of this file have none to speak of.
      const paced = await startTestApp({ telegramBotUsername: "safar_test_bot", mirrorPacing: { private: { capacity: 5, refillMs: 1_000 } } });
      try {
        const at = (seconds: number) => paced.setNow(new Date(NOON.getTime() + seconds * 1_000));
        at(0);
        const own = mirrorsKit(paced);
        const company = await own.newCompany("Paced");
        const driver = await own.onRoad(company, "Должники");
        // The first check after an update: twelve loads nobody has paid since September.
        for (let load = 0; load < 12; load++) await own.newLoad(company, driver.tripId, { loadDate: "2026-09-01" });
        expect(await own.ok<{ written: number }>(await postJson(paced, "/api/notifications/overdue-check", undefined, company.admin))).toEqual({ written: 12 });
        const owner = await own.telegramIdOf(company.ownerUserId);
        const got = () => own.privateTo(owner).length;
        const sends = () => paced.telegram.calls.filter((call) => call.method === "sendMessage").length;

        await paced.outbox.tick();
        expect(got()).toBe(5);
        // The same moment again: nothing more, and nothing asked of Telegram.
        await paced.outbox.tick();
        expect([got(), sends()]).toEqual([5, 5]);
        at(1);
        await paced.outbox.tick();
        expect(got()).toBe(6);
        at(3);
        await paced.outbox.tick();
        expect(got()).toBe(8);
        // Waiting for a token is no try.
        expect((await own.notifications(company.id)).filter((row) => row.status === "pending").map((row) => row.attempts)).toEqual([0, 0, 0, 0]);

        // Telegram says "slow down, 30 seconds" to the next message: the three behind it are not even tried.
        at(10);
        paced.telegram.reset();
        paced.telegram.failNext(429, 1, "Too Many Requests: retry after 30", 30);
        await paced.outbox.tick();
        expect([got(), sends()]).toEqual([0, 1]);
        expect((await own.notifications(company.id)).filter((row) => row.status === "pending").map((row) => [row.attempts, row.error])).toEqual([
          [1, "rate_limited"],
          [0, null],
          [0, null],
          [0, null],
        ]);
        // Before the 30 seconds are over nothing is asked of Telegram, for this owner or any other.
        const other = await own.newCompany("Paced other");
        const otherDriver = await own.onRoad(other, "Сосед");
        await own.ok(await own.closeMine(otherDriver.cookie));
        at(39);
        await paced.outbox.tick();
        expect(sends()).toBe(1);
        // After them everything goes out, the neighbour's too.
        at(40);
        await paced.outbox.tick();
        expect(got()).toBe(4);
        expect(own.privateTo(await own.telegramIdOf(other.ownerUserId))).toHaveLength(1);
        expect((await own.notifications(company.id)).map((row) => row.status)).toEqual(Array.from({ length: 12 }, () => "sent"));
      } finally {
        await paced.close();
      }
    });

    it("waits for a Telegram that is out of reach, by the schedule of the waits, and never fails the request that caused it", async () => {
      const { company, first } = await withOwners("Unreachable");
      const driver = await kit.onRoad(company, "Сеть");
      app.telegram.down();
      // The closing itself does not notice.
      await kit.ok(await kit.closeMine(driver.cookie));
      let at = NOON.getTime();
      for (const wait of [15_000, 30_000, 60_000]) {
        app.setNow(new Date(at));
        expect(await app.outbox.tick()).toMatchObject({ notified: 0 });
        const row = (await app.query<{ status: string; error: string; next: Date }>("SELECT status, error, next_try_at AS next FROM notifications WHERE company_id = $1 AND user_id = $2", [company.id, first.userId]))[0]!;
        expect(row).toMatchObject({ status: "pending", error: "unreachable" });
        expect(row.next.getTime() - at).toBe(wait);
        at = row.next.getTime();
      }
      app.telegram.down(false);
      app.setNow(new Date(at));
      expect(await app.outbox.tick()).toMatchObject({ notified: 2 });
      expect(kit.privateTo(first.telegramId)).toHaveLength(1);
    });

    it("gives up a message Telegram refuses for what it is after five tries, and the admin sends it again", async () => {
      const { company, first } = await withOwners("Refused");
      const driver = await kit.onRoad(company, "Отказ бота");
      await app.query("UPDATE memberships SET is_active = false WHERE company_id = $1 AND user_id <> $2 AND role = 'owner'", [company.id, first.userId]);
      await kit.ok(await kit.closeMine(driver.cookie));
      app.telegram.failNext(400, 5, "Bad Request: message text is empty");
      for (let attempt = 0; attempt < 5; attempt++) {
        app.setNow(new Date(NOON.getTime() + attempt * 900_000));
        await app.outbox.tick();
      }
      expect(await told(company)).toMatchObject([{ status: "failed", error: "refused", attempts: 5 }]);
      expect(await kit.ok(await postJson(app, "/api/mirrors/retry", { channel: "notifications" }, company.admin))).toEqual({ requeued: 1 });
      await app.outbox.tick();
      expect(await told(company)).toMatchObject([{ status: "sent", error: null }]);
      expect(kit.privateTo(first.telegramId)).toHaveLength(1);
    });

    it("sends no button when the installation does not say what the bot is called, and drops a notification for a person who is no longer an owner", async () => {
      const nameless = await startTestApp();
      try {
        nameless.setNow(NOON);
        const own = mirrorsKit(nameless);
        const company = await own.newCompany("Nameless");
        const second = await own.member(company.id, "owner", "Уходящий");
        const driver = await own.onRoad(company, "Без имени");
        await own.ok(await own.closeMine(driver.cookie));
        await own.ok(await patchJson(nameless, `/api/members/${second.userId}`, { role: "office" }, company.admin));
        await nameless.outbox.tick();
        const first = await own.telegramIdOf(company.ownerUserId);
        expect(own.privateTo(first)).toMatchObject([{ button: undefined }]);
        expect(own.privateTo(second.telegramId)).toEqual([]);
        expect((await own.notifications(company.id)).map((row) => [row.status, row.error])).toEqual([
          ["sent", null],
          ["failed", "obsolete"],
        ]);
        expect(await own.ok(await get(nameless, "/api/notifications/settings", company.owner))).toMatchObject({ botLink: null });
      } finally {
        await nameless.close();
      }
    });

    it("says nothing of a token or an address in the log, whatever fails", async () => {
      const logged: string[] = [];
      const logStream = new Writable({
        write(chunk, _encoding, done) {
          logged.push(String(chunk));
          done();
        },
      });
      const loud = await startTestApp({ logStream });
      try {
        loud.setNow(NOON);
        const own = mirrorsKit(loud);
        const company = await own.newCompany("Loud");
        const chatId = await own.bind(company);
        const driver = await own.onRoad(company, "Громкий");
        loud.telegram.down();
        await own.ok(await own.closeMine(driver.cookie));
        await loud.outbox.tick();
        loud.telegram.down(false);
        loud.telegram.group(chatId)!.botStatus = "kicked";
        loud.setNow(new Date(NOON.getTime() + 60_000));
        await loud.outbox.tick();
        const log = logged.join("");
        expect(log).toContain("was not sent");
        expect(log).not.toContain("AAF-test-token");
        expect(log).not.toContain("api.telegram.org");
      } finally {
        await loud.close();
      }
    });
  });

  describe("an advance nobody can confirm", () => {
    it("is told to the owner on the page of the driver and the form of the advance: the card has no account, or its account has no working access", async () => {
      const { company } = await withOwners("No access");
      const linked = await kit.newDriver(company, "С доступом");
      const closed = await kit.newDriver(company, "Закрытый");
      const cardless = await kit.newCard(company, "Без аккаунта");
      await kit.ok(await patchJson(app, `/api/members/${closed.userId}`, { isActive: false }, company.admin));

      const page = async (driverId: number) => (await kit.driverPage(company, driverId)).driver;
      expect(await page(linked.id)).toMatchObject({ hasAccount: true, canConfirm: true });
      // The card is linked, but the member was switched off: he cannot sign in, so he cannot confirm.
      expect(await page(closed.id)).toMatchObject({ hasAccount: true, canConfirm: false });
      expect(await page(cardless)).toMatchObject({ hasAccount: false, canConfirm: false });
      const list = (await kit.wallets(company)).drivers.map((item) => [item.driver.name, item.driver.hasAccount, item.driver.canConfirm]);
      expect(list).toEqual(expect.arrayContaining([["С доступом", true, true], ["Закрытый", true, false], ["Без аккаунта", false, false]]));

      // The advance itself is still issued (the money leaves the cash desk) and waits; the access given back, it can be confirmed.
      const advance = await kit.issue(company, closed.id);
      await kit.refused(await kit.confirm(closed.cookie, advance.id), 401, "unauthorized");
      await kit.ok(await patchJson(app, `/api/members/${closed.userId}`, { isActive: true }, company.admin));
      expect(await page(closed.id)).toMatchObject({ canConfirm: true });
    });
  });

  it("uses TODAY as the day of NOON", () => {
    expect(TODAY).toBe("2026-11-26");
  });
});
