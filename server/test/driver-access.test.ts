import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, TODAY, type Company, type Driver, type MyAdvance } from "./helpers/advances.js";
import { get, patchJson, postJson, putJson, signInAs } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { spendingKit } from "./helpers/spending.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * What a driver is let into. The driver's wallet is the first screen of the role with the fewest rights, and the
 * first time that role reads money: everything else of the application stays closed to it, and of the wallets it
 * sees its own and no other.
 */
describe("what a driver is let into", () => {
  let app: TestApp;
  let kit: ReturnType<typeof spendingKit>;
  let company: Company;
  let driver: Driver;
  let colleague: Driver;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = spendingKit(app);
    company = await kit.newCompany("Access");
    driver = await kit.newDriver(company, "Свой");
    colleague = await kit.newDriver(company, "Коллега");
  });

  afterAll(async () => {
    await app?.close();
  });

  /** The routes a driver may call: his own, the sign-in, and what every signed-in person needs. Everything else is 403. */
  const OPEN_TO_A_DRIVER = [
    "GET /api/config",
    "GET /api/currencies",
    "GET /api/health",
    "GET /api/me",
    "GET /api/me/advance-claims",
    "GET /api/me/attachments/:id/file",
    "GET /api/me/coupon-requests",
    "GET /api/me/coupons",
    "GET /api/me/driver",
    "GET /api/me/exchanges",
    "GET /api/me/expense-options",
    "GET /api/me/expenses",
    "GET /api/me/expenses/:id/attachments",
    "GET /api/me/history/:entity/:id",
    "GET /api/me/money-requests",
    "GET /api/me/payment-requests",
    "GET /api/me/proofs",
    "GET /api/me/request-options",
    "GET /api/me/road",
    "GET /api/me/salary",
    "GET /api/me/trips",
    "GET /api/me/trips/:id",
    "GET /api/me/wallet",
    "PATCH /api/me",
    "PATCH /api/me/trip",
    "POST /api/auth/dev",
    "POST /api/auth/logout",
    "POST /api/auth/telegram",
    "POST /api/auth/telegram-widget",
    "POST /api/me/advance-claims",
    "POST /api/me/advance-claims/:id/cancel",
    "POST /api/me/advances/:id/confirm",
    "POST /api/me/advances/:id/deny",
    "POST /api/me/coupon-fills",
    "POST /api/me/coupon-fills/:id/cancel",
    "POST /api/me/coupon-requests",
    "POST /api/me/coupon-requests/:id/cancel",
    "POST /api/me/coupons/seen",
    "POST /api/me/exchanges",
    "POST /api/me/exchanges/:id/cancel",
    "POST /api/me/expenses",
    "POST /api/me/expenses/:id/cancel",
    "POST /api/me/expenses/:id/photo",
    "POST /api/me/marks",
    "POST /api/me/money-requests",
    "POST /api/me/money-requests/:id/cancel",
    "POST /api/me/payment-requests",
    "POST /api/me/payment-requests/:id/cancel",
    "POST /api/me/payment-requests/:id/pay",
    "POST /api/me/place",
    // An admin's way into another role and back: a driver who is not one gets 403 (switch-role.test.ts).
    "POST /api/me/role",
    "POST /api/me/trip/close",
    "POST /api/me/trip/start",
    "POST /api/me/trips/:id/odometer",
    "PUT /api/me/exchanges/:id",
    "PUT /api/me/expenses/:id",
  ];

  /** The routes of the API as the application registered them, without the HEAD twin Fastify gives every GET. */
  const apiRoutes = () => app.routes.filter((route) => route.url.startsWith("/api/") && route.method !== "HEAD");
  const nameOf = (route: { method: string; url: string }) => `${route.method} ${route.url}`;
  /** Where Telegram delivers the updates of the bot: the one route that has no session at all. Its secret lets a request in, and nothing else does. */
  const WEBHOOK = "/api/telegram/webhook";
  const isOpen = (route: { method: string; url: string }) => route.url === "/api/me" || route.url.startsWith("/api/me/") || route.url.startsWith("/api/auth/") || ["/api/config", "/api/health", "/api/currencies"].includes(route.url);
  /** A route called as a driver would call it: every parameter of the path filled with an id that could be one. */
  const call = (route: { method: string; url: string }, cookie: string | undefined, id: string) => {
    const reads = route.method === "GET" || route.method === "HEAD";
    return fetch(`${app.baseUrl}${route.url.replace(/:[A-Za-z]+/g, id)}`, {
      method: route.method,
      headers: { ...(cookie ? { cookie } : {}), ...(reads ? {} : { "content-type": "application/json" }) },
      body: reads ? undefined : "{}",
    });
  };

  describe("every route of the application", () => {
    it("is known to this test: the list of what is open to a driver is exactly this, and the application has many more", () => {
      const routes = apiRoutes();
      expect(routes.filter(isOpen).map(nameOf).sort()).toEqual(OPEN_TO_A_DRIVER);
      // The walk below is worth what it walks: the routes of every section are among them.
      expect(routes.length).toBeGreaterThan(60);
      for (const closed of [
        "GET /api/cash",
        "GET /api/trips",
        "GET /api/clients/debts",
        "GET /api/drivers/wallets",
        "GET /api/drivers/:id/wallet",
        "POST /api/advances",
        "POST /api/drivers/:id/returns",
        "GET /api/members",
        "GET /api/rates",
        // The proofs and the histories as the owner and the admin read them, and the expense the admin records for a driver.
        "GET /api/expenses/:id/attachments",
        "GET /api/attachments/:id/file",
        "GET /api/history/:entity/:id",
        "POST /api/trips/:id/driver-expenses",
        // What the owner and the admin read and correct of the drivers' expenses and exchanges.
        "GET /api/expenses",
        "GET /api/exchanges",
        "PUT /api/exchanges/:id",
        "POST /api/exchanges/:id/cancel",
        "PUT /api/cash/expenses/:expenseId",
        "POST /api/cash/documents/:id/cancel",
        // The end of a trip as the owner and the admin see it, and the salaries: the driver has his own under /api/me.
        "POST /api/trips/:id/close",
        "POST /api/trips/:id/confirm",
        "PUT /api/trips/:id/salary",
        "GET /api/drivers/salaries",
        "GET /api/drivers/:id/salary",
        "POST /api/drivers/:id/salary/payouts",
        "POST /api/drivers/:id/salary/offsets",
        "POST /api/drivers/:id/salary/offsets/:documentId/cancel",
        // The mirrors and the settings of the company are the admin's; the switches of the notifications are an owner's.
        "GET /api/mirrors/status",
        "POST /api/mirrors/retry",
        "POST /api/mirrors/send-skipped",
        "GET /api/company-settings",
        "PATCH /api/company-settings",
        "GET /api/notifications/settings",
        "PUT /api/notifications/settings",
        "POST /api/notifications/overdue-check",
        // The closing of the month and the opening balances of the launch day are the admin's.
        "GET /api/month-end",
        "POST /api/month-end/run",
        "POST /api/month-end/repeat",
        "GET /api/period",
        "GET /api/opening",
        "POST /api/opening/wallets",
        "PUT /api/opening/wallets/:id",
        "POST /api/opening/wallets/:id/cancel",
        "PUT /api/opening/cash/:id",
        "POST /api/opening/cash/:id/cancel",
        "POST /api/opening/debts",
        "PUT /api/opening/debts/:id",
        "POST /api/opening/debts/:id/cancel",
      ]) {
        expect(routes.map(nameOf), closed).toContain(closed);
      }
    });

    it("answers 403 to a driver, with a card or without one, unless it is his own or everybody's", async () => {
      const cardless = await kit.member(company.id, "driver", "Без карточки");
      const walked: string[] = [];
      // What the colleague recorded himself: an expense and an exchange, each a form with a document of its own.
      const other = await kit.categoryId(company, "Другое");
      const expense = await kit.spend(colleague, other, { amountMinor: "100" });
      const exchange = await kit.exchange(colleague);
      const before = { wallet: await kit.totals(company.id, "driver_wallet"), documents: await kit.count("documents WHERE company_id = $1", [company.id]) };
      for (const route of apiRoutes().filter((item) => !isOpen(item) && item.url !== WEBHOOK)) {
        // A number that is an id of something of the company, and a UUID that is an id of an advance of the colleague.
        const advance = await kit.issue(company, colleague.id, { amountMinor: "100" });
        for (const [who, cookie] of [["a driver", driver.cookie], ["a driver without a card", cardless.cookie]] as const) {
          // And the ids of the colleague's expense and exchange, and of their documents: the routes of the owner take those.
          for (const id of [String(colleague.id), advance.id, expense.id, expense.documentId, exchange.id, exchange.documentId]) {
            const response = await call(route, cookie, id);
            expect(response.status, `${nameOf(route)} as ${who}`).toBe(403);
            expect(await response.json(), `${nameOf(route)} as ${who}`).toEqual({ error: "forbidden" });
          }
        }
        // The HEAD twin of a GET is as closed as the GET.
        if (route.method === "GET") expect((await call({ method: "HEAD", url: route.url }, driver.cookie, String(colleague.id))).status, `HEAD ${route.url}`).toBe(403);
        await kit.ok(await kit.cancelAdvance(company.owner, advance.id));
        walked.push(nameOf(route));
      }
      expect(walked.length).toBeGreaterThan(50);
      // Nothing was written by any of it: the advances of the walk are all cancelled, and nothing else moved.
      expect(await kit.totals(company.id, "driver_wallet")).toEqual(before.wallet);
      expect(await kit.totals(company.id, "advance_pending")).toEqual({ USD: ["0", "0"] });
      // Each turn of the walk issued an advance and cancelled it: two documents, and not one more.
      expect(await kit.count("documents WHERE company_id = $1", [company.id])).toBe(before.documents + 2 * walked.length);
      expect(await kit.expenseRow(expense.id)).toMatchObject({ document_id: expense.documentId, amount_minor: "100" });
      expect(await kit.exchangeRow(exchange.id)).toMatchObject({ document_id: exchange.documentId });
      // The colleague cancels what he recorded: the tests below start from wallets that hold nothing.
      await kit.ok(await kit.cancelExpense(colleague.cookie, expense.id, expense.documentId));
      await kit.ok(await kit.cancelExchange(colleague.cookie, exchange.id, exchange.documentId));
    });

    it("answers 401 to nobody at all, whatever it is, and the driver's own routes too", async () => {
      for (const route of apiRoutes().filter((item) => !item.url.startsWith("/api/auth/") && !["/api/config", "/api/health"].includes(item.url))) {
        const response = await call(route, undefined, uuid());
        expect(response.status, nameOf(route)).toBe(401);
        expect(await response.json(), nameOf(route)).toEqual({ error: "unauthorized" });
      }
    });

    it("has one route with no session at all, the webhook of the bot, and it does nothing for anybody who lacks Telegram's secret", async () => {
      // Every other route outside the sign-in asks for a session first (the walk above); this one never does.
      expect(apiRoutes().map(nameOf)).toContain(`POST ${WEBHOOK}`);
      const before = await kit.count("telegram_updates");
      const update = { update_id: 424242, message: { message_id: 1, from: { id: driver.telegramId }, chat: { id: driver.telegramId, type: "private" }, photo: [{ file_id: "f", file_unique_id: "u" }] } };
      const send = (cookie: string | undefined, secret?: string) =>
        fetch(`${app.baseUrl}${WEBHOOK}`, { method: "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...(secret === undefined ? {} : { "x-telegram-bot-api-secret-token": secret }) }, body: JSON.stringify(update) });
      // A session is no key to it, whoever's it is; nor is a guess at the secret.
      for (const cookie of [undefined, driver.cookie, company.owner, company.admin]) {
        await kit.refused(await send(cookie), 401, "unauthorized");
        await kit.refused(await send(cookie, "a-guess"), 403, "forbidden");
      }
      expect(await kit.count("telegram_updates")).toBe(before);
      expect(await kit.count("attachments")).toBe(0);
      expect(app.telegram.messages).toEqual([]);
    });

    it("gives the driver's own routes to a driver alone: the owner, the admin and the office get 403", async () => {
      const advance = await kit.issue(company, driver.id, { amountMinor: "300" });
      for (const [who, cookie] of [["the owner", company.owner], ["the admin", company.admin], ["the office", company.office]] as const) {
        await kit.refused(await get(app, "/api/me/driver", cookie), 403, "forbidden");
        await kit.refused(await get(app, "/api/me/wallet", cookie), 403, "forbidden");
        // Not even the confirmation of an advance they issued themselves.
        const response = await kit.confirm(cookie, advance.id);
        expect(response.status, who).toBe(403);
        expect(await response.json(), who).toEqual({ error: "forbidden" });
      }
      expect((await kit.rowOf(advance.id))!.confirmed).toBe(false);
      // Nor do they record, correct or cancel an expense or an exchange in a driver's name, or read his lists as he does.
      const other = await kit.categoryId(company, "Другое");
      const expense = await kit.spend(driver, other, { amountMinor: "100" });
      const exchange = await kit.exchange(driver);
      for (const [who, cookie] of [["the owner", company.owner], ["the admin", company.admin], ["the office", company.office]] as const) {
        const answers = [
          await get(app, "/api/me/expense-options", cookie),
          await get(app, "/api/me/expenses", cookie),
          await get(app, "/api/me/exchanges", cookie),
          await kit.postExpense(cookie, kit.expenseBody(other)),
          await kit.putExpense(cookie, expense.id, kit.expenseEdit(expense, { amountMinor: "1" })),
          await kit.cancelExpense(cookie, expense.id, expense.documentId),
          await kit.postExchange(cookie, kit.exchangeBody()),
          await kit.putExchange(cookie, exchange.id, kit.exchangeEdit(exchange, { toAmountMinor: "1" })),
          await kit.cancelExchange(cookie, exchange.id, exchange.documentId),
          await patchJson(app, "/api/me/trip", { odometerStartKm: 1 }, cookie),
        ];
        for (const answer of answers) {
          expect(answer.status, who).toBe(403);
          expect(await answer.json(), who).toEqual({ error: "forbidden" });
        }
      }
      expect(await kit.expenseRow(expense.id)).toMatchObject({ document_id: expense.documentId, amount_minor: "100" });
      expect(await kit.exchangeRow(exchange.id)).toMatchObject({ document_id: exchange.documentId, to_amount_minor: "900000" });
      expect(await kit.count("expenses WHERE company_id = $1", [company.id])).toBe(2);
      // The office has no screens at all: the routes of the owner are closed to it as well.
      for (const path of ["/api/advances", "/api/drivers/wallets", `/api/drivers/${driver.id}/wallet`, "/api/expenses", `/api/expenses?driverId=${driver.id}`, "/api/exchanges"]) await kit.refused(await get(app, path, company.office), 403, "forbidden");
      await kit.refused(await putJson(app, `/api/cash/expenses/${expense.id}`, { id: uuid(), docDate: TODAY, categoryId: other, scope: "company", currency: "USD", amountMinor: "1" }, company.office), 403, "forbidden");
      await kit.refused(await postJson(app, `/api/cash/documents/${expense.documentId}/cancel`, undefined, company.office), 403, "forbidden");
      await kit.refused(await putJson(app, `/api/exchanges/${exchange.id}`, { documentId: uuid(), docDate: TODAY, fromCurrency: "USD", fromAmountMinor: "1", toCurrency: "RUB", toAmountMinor: "1000" }, company.office), 403, "forbidden");
      await kit.refused(await postJson(app, `/api/exchanges/${exchange.id}/cancel`, undefined, company.office), 403, "forbidden");
      await kit.ok(await kit.cancelExpense(driver.cookie, expense.id, expense.documentId));
      await kit.ok(await kit.cancelExchange(driver.cookie, exchange.id, exchange.documentId));
      await kit.refused(await kit.postAdvance(company.office, kit.advanceBody(driver.id)), 403, "forbidden");
      await kit.refused(await kit.postReturn(company.office, driver.id, kit.returnBody()), 403, "forbidden");
      await kit.refused(await kit.cancelAdvance(company.office, advance.id), 403, "forbidden");
      await kit.refused(await kit.unconfirm(company.office, advance.id), 403, "forbidden");
      await kit.ok(await kit.cancelAdvance(company.owner, advance.id));
    });
  });

  describe("another driver's money", () => {
    it("is not confirmed, and is not even detected: an advance of a colleague answers as one that does not exist", async () => {
      const theirs = await kit.issue(company, colleague.id, { amountMinor: "77700" });
      const missing = uuid();

      const answers = [await kit.confirm(driver.cookie, theirs.id), await kit.confirm(driver.cookie, missing)];
      const bodies = await Promise.all(answers.map((answer) => answer.text()));

      // The same status, the same body, the same headers that say anything.
      expect(answers.map((answer) => answer.status)).toEqual([404, 404]);
      expect(bodies[0]).toBe(bodies[1]);
      expect(JSON.parse(bodies[0]!)).toEqual({ error: "not_found" });
      expect(answers[0]!.headers.get("content-type")).toBe(answers[1]!.headers.get("content-type"));
      // Nothing was written, and it still waits for the colleague.
      expect((await kit.rowOf(theirs.id))!.confirmed).toBe(false);
      expect(await kit.count("documents WHERE company_id = $1 AND kind = 'advance_confirm'", [company.id])).toBe(0);

      // The same once it is confirmed by its driver (a confirmed advance of one's own would answer 200), and once it is cancelled.
      await kit.ok(await kit.confirm(colleague.cookie, theirs.id), 201);
      await kit.refused(await kit.confirm(driver.cookie, theirs.id), 404, "not_found");
      const cancelled = await kit.issue(company, colleague.id, { amountMinor: "100" });
      await kit.ok(await kit.cancelAdvance(company.owner, cancelled.id));
      await kit.refused(await kit.confirm(driver.cookie, cancelled.id), 404, "not_found");
      await kit.refused(await kit.confirm(colleague.cookie, cancelled.id), 409, "advance_cancelled");
    });

    it("is not his to read or change when it is an expense or an exchange: a colleague's answers as one that does not exist", async () => {
      const other = await kit.categoryId(company, "Другое");
      const theirs = { expense: await kit.spend(colleague, other, { amountMinor: "4200" }), exchange: await kit.exchange(colleague, { fromAmountMinor: "100", toAmountMinor: "9000" }) };
      const missing = uuid();

      const attempts: Array<(id: string) => Promise<Response>> = [
        (id) => kit.putExpense(driver.cookie, id, kit.expenseEdit(theirs.expense, { amountMinor: "1" })),
        (id) => kit.cancelExpense(driver.cookie, id, theirs.expense.documentId),
        (id) => kit.putExchange(driver.cookie, id, kit.exchangeEdit(theirs.exchange, { toAmountMinor: "1" })),
        (id) => kit.cancelExchange(driver.cookie, id, theirs.exchange.documentId),
      ];
      for (const [index, send] of attempts.entries()) {
        // The colleague's own, and one that nobody has: the same status, the same body, the same headers that say anything.
        const answers = [await send(index < 2 ? theirs.expense.id : theirs.exchange.id), await send(missing)];
        const bodies = await Promise.all(answers.map((answer) => answer.text()));
        expect(answers.map((answer) => answer.status)).toEqual([404, 404]);
        expect(bodies[0]).toBe(bodies[1]);
        expect(JSON.parse(bodies[0]!)).toEqual({ error: "not_found" });
        expect(answers[0]!.headers.get("content-type")).toBe(answers[1]!.headers.get("content-type"));
      }
      // An expense is not found under the id of an exchange, nor the other way round.
      await kit.refused(await kit.cancelExpense(driver.cookie, theirs.exchange.id, theirs.exchange.documentId), 404, "not_found");
      await kit.refused(await kit.cancelExchange(driver.cookie, theirs.expense.id, theirs.expense.documentId), 404, "not_found");
      // Nothing was written, and both still stand as the colleague recorded them.
      expect(await kit.expenseRow(theirs.expense.id)).toMatchObject({ document_id: theirs.expense.documentId, amount_minor: "4200", driver_id: colleague.id });
      expect(await kit.exchangeRow(theirs.exchange.id)).toMatchObject({ document_id: theirs.exchange.documentId, to_amount_minor: "9000", driver_id: colleague.id });
      expect(await kit.count("documents WHERE company_id = $1 AND kind = 'reversal' AND reverses_document_id = ANY($2::uuid[])", [company.id, [theirs.expense.documentId, theirs.exchange.documentId]])).toBe(0);

      // His lists are his own: what the colleague recorded is in none of them, and no parameter of a request makes it so.
      expect((await kit.myExpenses(driver.cookie)).expenses).toEqual([]);
      expect((await kit.myExchanges(driver.cookie)).exchanges).toEqual([]);
      expect((await kit.movementsOf(driver.cookie)).filter((movement) => movement.expenseId !== null || movement.exchangeId !== null)).toEqual([]);
      for (const path of [`/api/me/expenses?driverId=${colleague.id}`, `/api/me/exchanges?driverId=${colleague.id}`, `/api/me/expense-options?driverId=${colleague.id}`]) await kit.refused(await get(app, path, driver.cookie), 400, "bad_request");
      // A driver named in the body of a new expense or exchange is no way round either: the routes take no such thing.
      await kit.refused(await kit.postExpense(driver.cookie, { ...kit.expenseBody(other), driverId: colleague.id }), 400, "bad_request");
      await kit.refused(await kit.postExchange(driver.cookie, { ...kit.exchangeBody(), driverId: colleague.id }), 400, "bad_request");
      // What he records himself is his, and the colleague's wallet is not touched by it.
      const theirWallet = await kit.totals(company.id, "driver_wallet", colleague.id);
      const mine = await kit.spend(driver, other, { amountMinor: "300" });
      expect(await kit.totals(company.id, "driver_wallet", colleague.id)).toEqual(theirWallet);
      expect((await kit.totals(company.id, "driver_wallet", driver.id)).USD).toEqual(["-300", "-300"]);
      expect((await kit.expenseRow(mine.id))!.driver_id).toBe(driver.id);
      // The same once the colleague has cancelled them (a cancelled form of one's own would answer 200).
      await kit.ok(await kit.cancelExpense(colleague.cookie, theirs.expense.id, theirs.expense.documentId));
      await kit.ok(await kit.cancelExchange(colleague.cookie, theirs.exchange.id, theirs.exchange.documentId));
      await kit.refused(await kit.cancelExpense(driver.cookie, theirs.expense.id, theirs.expense.documentId), 404, "not_found");
      await kit.refused(await kit.cancelExchange(driver.cookie, theirs.exchange.id, theirs.exchange.documentId), 404, "not_found");
      await kit.ok(await kit.cancelExpense(driver.cookie, mine.id, mine.documentId));
    });

    it("is not in his wallet, his advances or his movements, and no parameter of a request makes it so", async () => {
      const own = await kit.issue(company, driver.id, { amountMinor: "1100" });

      const mine = await kit.myWallet(driver.cookie);
      expect(mine.wallet.balances).toEqual([]);
      expect(mine.advances.map((advance) => advance.id)).toEqual([own.id]);
      expect(mine.movements).toEqual([]);
      expect(await kit.myDriver(driver.cookie)).toEqual({ today: TODAY, settlement: null, driver: { id: driver.id, name: "Свой" }, trip: null, nextTrip: null });
      // The colleague, meanwhile, holds 777.00.
      expect((await kit.myWallet(colleague.cookie)).wallet.netUsdMinor).toBe("77700");

      // A driver named in the query is no way round: the routes take no such thing.
      await kit.refused(await get(app, `/api/me/wallet?driverId=${colleague.id}`, driver.cookie), 400, "bad_request");
      // Nor is one named in the body of a confirmation.
      await kit.refused(await postJson(app, `/api/me/advances/${own.id}/confirm`, { documentId: uuid(), driverId: colleague.id }, driver.cookie), 400, "bad_request");
      await kit.ok(await kit.cancelAdvance(company.owner, own.id));
    });
  });

  describe("a driver and his card", () => {
    it("without a card: every route of his answers 409 no_driver_card, and nothing is confirmed", async () => {
      const cardless = await kit.member(company.id, "driver", "Ждёт карточку");
      const advance = await kit.issue(company, driver.id, { amountMinor: "500" });

      await kit.refused(await get(app, "/api/me/driver", cardless.cookie), 409, "no_driver_card");
      await kit.refused(await get(app, "/api/me/wallet", cardless.cookie), 409, "no_driver_card");
      await kit.refused(await kit.confirm(cardless.cookie, advance.id), 409, "no_driver_card");
      await kit.refused(await kit.confirm(cardless.cookie, uuid()), 409, "no_driver_card");
      // The same of the expenses and the exchanges: there is no wallet to spend from, and nothing to list.
      const other = await kit.categoryId(company, "Другое");
      for (const path of ["/api/me/expense-options", "/api/me/expenses", "/api/me/exchanges"]) await kit.refused(await get(app, path, cardless.cookie), 409, "no_driver_card");
      await kit.refused(await kit.postExpense(cardless.cookie, kit.expenseBody(other)), 409, "no_driver_card");
      await kit.refused(await kit.putExpense(cardless.cookie, uuid(), kit.expenseEdit(kit.expenseBody(other))), 409, "no_driver_card");
      await kit.refused(await kit.cancelExpense(cardless.cookie, uuid(), uuid()), 409, "no_driver_card");
      await kit.refused(await kit.postExchange(cardless.cookie, kit.exchangeBody()), 409, "no_driver_card");
      await kit.refused(await kit.putExchange(cardless.cookie, uuid(), kit.exchangeEdit(kit.exchangeBody())), 409, "no_driver_card");
      await kit.refused(await kit.cancelExchange(cardless.cookie, uuid(), uuid()), 409, "no_driver_card");
      await kit.refused(await patchJson(app, "/api/me/trip", { odometerStartKm: 1 }, cardless.cookie), 409, "no_driver_card");
      expect(await kit.count("expenses WHERE company_id = $1 AND created_by = $2", [company.id, cardless.userId])).toBe(0);
      // What every signed-in person has, he has.
      expect((await get(app, "/api/me", cardless.cookie)).status).toBe(200);
      expect((await get(app, "/api/currencies", cardless.cookie)).status).toBe(200);
      expect((await kit.rowOf(advance.id))!.confirmed).toBe(false);
      await kit.ok(await kit.cancelAdvance(company.owner, advance.id));
    });

    it("whose card is unlinked while he is signed in loses the wallet at once; linked to another member, the wallet is that member's", async () => {
      const first = await kit.newDriver(company, "Был привязан");
      const advance = await kit.issue(company, first.id, { amountMinor: "2200" });
      const confirmed = await kit.issued(company, first, { amountMinor: "3300" });
      expect((await kit.myWallet(first.cookie)).wallet.netUsdMinor).toBe("3300");

      // The admin unlinks the card: the same cookie, the next request.
      await kit.ok(await patchJson(app, `/api/drivers/${first.id}`, { userId: null }, company.admin));
      await kit.refused(await get(app, "/api/me/wallet", first.cookie), 409, "no_driver_card");
      await kit.refused(await get(app, "/api/me/driver", first.cookie), 409, "no_driver_card");
      await kit.refused(await kit.confirm(first.cookie, advance.id), 409, "no_driver_card");
      // Not even the state of the advance he confirmed a minute ago.
      await kit.refused(await kit.confirm(first.cookie, confirmed.id), 409, "no_driver_card");
      expect((await kit.rowOf(advance.id))!.confirmed).toBe(false);

      // The card goes to another member: the wallet and what waits are his now, and he confirms it in his own name.
      const next = await kit.member(company.id, "driver", "Новый человек");
      await kit.ok(await patchJson(app, `/api/drivers/${first.id}`, { userId: next.userId }, company.admin));
      const taken = await kit.myWallet(next.cookie);
      expect(taken.wallet.netUsdMinor).toBe("3300");
      expect(taken.advances.map((item) => item.id)).toEqual([advance.id]);
      await kit.ok(await kit.confirm(next.cookie, advance.id), 201);
      expect((await kit.rowOf(advance.id))!.confirmed_by).toBe(next.userId);
      await kit.refused(await get(app, "/api/me/wallet", first.cookie), 409, "no_driver_card");
    });

    it("whose access is closed while he is signed in is out at once, and is not back in with the old cookie when it is opened again", async () => {
      const closed = await kit.newDriver(company, "Закрыли доступ");
      const advance = await kit.issue(company, closed.id, { amountMinor: "4400" });

      await kit.ok(await patchJson(app, `/api/members/${closed.userId}`, { isActive: false }, company.admin));
      await kit.refused(await get(app, "/api/me/wallet", closed.cookie), 401, "unauthorized");
      await kit.refused(await get(app, "/api/me/driver", closed.cookie), 401, "unauthorized");
      await kit.refused(await kit.confirm(closed.cookie, advance.id), 401, "unauthorized");
      expect((await kit.rowOf(advance.id))!.confirmed).toBe(false);

      await kit.ok(await patchJson(app, `/api/members/${closed.userId}`, { isActive: true }, company.admin));
      await kit.refused(await kit.confirm(closed.cookie, advance.id), 401, "unauthorized");
      // Signed in anew he is the driver of his card again.
      const again = await signInAs(app, closed.telegramId);
      await kit.ok(await kit.confirm(again, advance.id), 201);
    });

    it("who is given another role (after his card is unlinked) is no driver the next request, with the same cookie", async () => {
      const promoted = await kit.newDriver(company, "Стал офисом");
      const advance = await kit.issue(company, promoted.id, { amountMinor: "5500" });

      // While the card is linked the role stays: the admin unlinks first.
      await kit.refused(await patchJson(app, `/api/members/${promoted.userId}`, { role: "office" }, company.admin), 409, "driver_card_linked");
      await kit.ok(await patchJson(app, `/api/drivers/${promoted.id}`, { userId: null }, company.admin));
      await kit.ok(await patchJson(app, `/api/members/${promoted.userId}`, { role: "office" }, company.admin));

      await kit.refused(await get(app, "/api/me/wallet", promoted.cookie), 403, "forbidden");
      await kit.refused(await get(app, "/api/me/driver", promoted.cookie), 403, "forbidden");
      await kit.refused(await kit.confirm(promoted.cookie, advance.id), 403, "forbidden");
      expect((await kit.rowOf(advance.id))!.confirmed).toBe(false);
    });

    it("whose card is switched off still sees what he holds and confirms what he was handed", async () => {
      const leaving = await kit.newDriver(company, "Уходит");
      const advance = await kit.issue(company, leaving.id, { amountMinor: "6600" });
      // The admin is refused by now (test/admin-people.test.ts); a card may have gone off before.
      await app.query("UPDATE drivers SET is_active = false WHERE id = $1", [leaving.id]);

      expect((await kit.myWallet(leaving.cookie)).advances.map((item) => item.id)).toEqual([advance.id]);
      await kit.ok(await kit.confirm(leaving.cookie, advance.id), 201);
      expect((await kit.myWallet(leaving.cookie)).wallet.netUsdMinor).toBe("6600");
      // But no new advance goes to a card that is switched off.
      await kit.refused(await kit.postAdvance(company.owner, kit.advanceBody(leaving.id)), 409, "inactive");
    });

    it("a confirmation and an unlinking of the card at the same moment: the advance is confirmed by its driver or not at all", async () => {
      for (let round = 0; round < 10; round++) {
        const racing = await kit.newDriver(company, `Гонка ${round}`);
        const advance = await kit.issue(company, racing.id, { amountMinor: "100" });

        const [confirmed, unlinked] = await Promise.all([kit.confirm(racing.cookie, advance.id), patchJson(app, `/api/drivers/${racing.id}`, { userId: null }, company.admin)]);

        expect(unlinked.status).toBe(200);
        const row = (await kit.rowOf(advance.id))!;
        if (confirmed.status === 201) expect(row).toMatchObject({ confirmed: true, confirmed_by: racing.userId });
        else {
          await kit.refused(confirmed, 409, "no_driver_card");
          expect(row.confirmed).toBe(false);
        }
      }
      await kit.checkInvariant(company.id);
    });
  });

  describe("two companies and one Telegram account", () => {
    it("a person who drives for both sees in each the wallet of that company, and confirms there only what was issued there", async () => {
      const north = await kit.newCompany("North");
      const south = await kit.newCompany("South");
      const telegramId = 97_531;
      // A driver of the north by the admin's hand; of the south by an invite link, which signs the person in there.
      const northMember = await app.admin.addMember(north.id, telegramId, "Тимур Север", "driver");
      const northCard = (await kit.ok<{ driver: { id: number } }>(await postJson(app, "/api/drivers", { name: "Тимур", userId: northMember.userId }, north.admin), 201)).driver.id;
      const northCookie = await signInAs(app, telegramId);
      const invite = (await kit.ok<{ invite: { webLink: string | null; telegramLink: string | null } }>(await postJson(app, "/api/invites", { name: "Тимур Юг", role: "driver" }, south.admin), 201)).invite;
      const link = new URL(invite.telegramLink ?? invite.webLink!);
      const joined = await postJson(app, "/api/auth/dev", { telegramId, invite: link.searchParams.get(invite.telegramLink ? "startapp" : "invite") });
      expect(joined.status).toBe(200);
      const southCookie = joined.headers.getSetCookie()[0]!.split(";")[0]!;
      const southUser = Number((await app.query<{ user_id: string }>("SELECT user_id FROM memberships WHERE company_id = $1 AND role = 'driver'", [south.id]))[0]!.user_id);
      const southCard = (await kit.ok<{ driver: { id: number } }>(await postJson(app, "/api/drivers", { name: "Тимур", userId: southUser }, south.admin), 201)).driver.id;
      // One person, one account, two sessions.
      expect(southUser).toBe(northMember.userId);
      expect(await (await get(app, "/api/me", northCookie)).json()).toMatchObject({ company: { id: north.id }, role: "driver", user: { name: "Тимур Север" } });
      expect(await (await get(app, "/api/me", southCookie)).json()).toMatchObject({ company: { id: south.id }, role: "driver", user: { name: "Тимур Юг" } });

      const northAdvance = await kit.issue(north, northCard, { amountMinor: "11100" });
      const southAdvance = await kit.issue(south, southCard, { currency: "UZS", amountMinor: "256000000" });

      // Each session sees the advance of its company and no other.
      const pending = async (cookie: string): Promise<MyAdvance[]> => (await kit.myWallet(cookie)).advances;
      expect((await pending(northCookie)).map((advance) => [advance.id, advance.currency])).toEqual([[northAdvance.id, "USD"]]);
      expect((await pending(southCookie)).map((advance) => [advance.id, advance.currency])).toEqual([[southAdvance.id, "UZS"]]);
      expect((await kit.myDriver(northCookie)).driver.id).toBe(northCard);
      expect((await kit.myDriver(southCookie)).driver.id).toBe(southCard);

      // The advance of the other company is not this session's to confirm, though the person is its very driver there.
      await kit.refused(await kit.confirm(northCookie, southAdvance.id), 404, "not_found");
      await kit.refused(await kit.confirm(southCookie, northAdvance.id), 404, "not_found");
      expect((await kit.rowOf(northAdvance.id))!.confirmed).toBe(false);
      expect((await kit.rowOf(southAdvance.id))!.confirmed).toBe(false);

      await kit.ok(await kit.confirm(northCookie, northAdvance.id), 201);
      expect((await kit.myWallet(northCookie)).wallet).toMatchObject({ balances: [{ currency: "USD", amountMinor: "11100" }], netUsdMinor: "11100" });
      expect((await kit.myWallet(southCookie)).wallet).toMatchObject({ balances: [], netUsdMinor: "0", pending: [{ currency: "UZS", amountMinor: "256000000" }] });
      await kit.ok(await kit.confirm(southCookie, southAdvance.id), 201);
      expect((await kit.myWallet(southCookie)).wallet).toMatchObject({ balances: [{ currency: "UZS", amountMinor: "256000000", usdMinor: "20000" }], netUsdMinor: "20000" });
      expect((await kit.myWallet(northCookie)).wallet).toMatchObject({ balances: [{ currency: "USD", amountMinor: "11100" }], netUsdMinor: "11100" });

      // Each owner sees the wallet of its own driver, and the journal of each company has its own lines.
      expect((await kit.wallets(north)).drivers.map((item) => [item.driver.id, item.wallet.netUsdMinor])).toEqual([[northCard, "11100"]]);
      expect((await kit.wallets(south)).drivers.map((item) => [item.driver.id, item.wallet.netUsdMinor])).toEqual([[southCard, "20000"]]);
      expect(await kit.totals(north.id, "driver_wallet")).toEqual({ USD: ["11100", "11100"] });
      expect(await kit.totals(south.id, "driver_wallet")).toEqual({ UZS: ["256000000", "20000"] });
      await kit.refused(await get(app, `/api/drivers/${southCard}/wallet`, north.owner), 404, "not_found");

      // Closing the access in one company ends that session and leaves the other as it was.
      await kit.ok(await patchJson(app, `/api/members/${northMember.userId}`, { isActive: false }, north.admin));
      await kit.refused(await get(app, "/api/me/wallet", northCookie), 401, "unauthorized");
      expect((await kit.myWallet(southCookie)).wallet.netUsdMinor).toBe("20000");
      await kit.checkInvariant(north.id);
      await kit.checkInvariant(south.id);
    });
  });
});
