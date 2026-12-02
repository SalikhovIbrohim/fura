import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Company } from "./helpers/advances.js";
import { deliver, photo, update, video, videoNote } from "./helpers/bot.js";
import { get, patchJson, postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { NOON, TODAY, mirrorsKit } from "./helpers/mirrors.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The mirror in the company's Telegram group: the command /bind, the topics, what every event says in both languages,
 * corrections and cancellations as replies, the proofs forwarded by their file ids, and the pacing. Telegram is a stub
 * (helpers/bot.ts); the worker of the queue is turned by hand (`app.outbox.tick()`).
 */
describe("the mirror in the Telegram group", () => {
  let app: TestApp;
  let kit: ReturnType<typeof mirrorsKit>;

  beforeAll(async () => {
    app = await startTestApp({ telegramBotUsername: "safar_test_bot" });
    app.setNow(NOON);
    kit = mirrorsKit(app);
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    app.telegram.reset();
    app.telegram.down(false);
    app.setNow(NOON);
  });

  describe("the command /bind", () => {
    it("binds the group when an active admin of the company sends it there, and the bot says so in the group", async () => {
      const company = await kit.newCompany("Bind");
      const chatId = kit.newGroup();
      const admin = await kit.telegramIdOf(company.adminUserId);

      const asked = await kit.say(chatId, admin, "/bind");

      expect(await kit.settings(company.id)).toMatchObject({ group: String(chatId), forum: true, cash_thread: null });
      const answer = app.telegram.messages.at(-1)!;
      expect(answer).toMatchObject({ chatId: String(chatId), replyTo: asked.message.message_id });
      expect(answer.text).toContain("Группа привязана");
      expect(answer.text).toContain("У каждой фуры будет своя тема");
      // The history says who did it.
      const audit = await app.query<{ user_id: number; after: { telegram_group_id: number } }>("SELECT user_id::int AS user_id, after FROM audit_log WHERE company_id = $1 AND table_name = 'company_settings' ORDER BY id DESC LIMIT 1", [company.id]);
      expect(audit[0]).toMatchObject({ user_id: company.adminUserId, after: { telegram_group_id: chatId } });
    });

    it("takes the command with the name of the bot after it, and answers in the topic it was sent in", async () => {
      const company = await kit.newCompany("Bind named");
      const chatId = kit.newGroup();
      await kit.say(chatId, await kit.telegramIdOf(company.adminUserId), "/bind@safar_test_bot", { message_thread_id: 77, is_topic_message: true });
      expect((await kit.settings(company.id)).group).toBe(String(chatId));
      // The stub knows no topic 77, so the answer was refused there; the binding stands all the same.
      const other = kit.newGroup();
      app.telegram.group(other)!.topics.set(5, { name: "Разное", deleted: false });
      await kit.say(other, await kit.telegramIdOf(company.adminUserId), "/bind@safar_test_bot", { message_thread_id: 5, is_topic_message: true });
      expect(app.telegram.messages.at(-1)).toMatchObject({ chatId: String(other), threadId: 5 });
      // The command of another bot of the group is not ours.
      const third = kit.newGroup();
      await kit.say(third, await kit.telegramIdOf(company.adminUserId), "/bind@another_bot");
      expect((await kit.settings(company.id)).group).toBe(String(other));
    });

    it("leaves the command of another bot alone also when the installation does not say what its own bot is called: Telegram is asked", async () => {
      // No TELEGRAM_BOT_USERNAME: the stub says the bot is called safar_test_bot.
      const nameless = await startTestApp();
      try {
        nameless.setNow(NOON);
        const own = mirrorsKit(nameless);
        const company = await own.newCompany("Nameless bot");
        const admin = await own.telegramIdOf(company.adminUserId);
        const chatId = own.newGroup();
        await own.say(chatId, admin, "/bind@another_bot");
        expect((await own.settings(company.id)).group).toBeNull();
        expect(nameless.telegram.messages).toEqual([]);
        // Its own name, in whatever case it is typed, is its own.
        await own.say(chatId, admin, "/bind@Safar_Test_Bot");
        expect((await own.settings(company.id)).group).toBe(String(chatId));
        expect(nameless.telegram.calls.filter((call) => call.method === "getMe").length).toBeGreaterThanOrEqual(1);
      } finally {
        await nameless.close();
      }
    });

    it("does nothing and says nothing when an owner, a driver, the office or a stranger sends it", async () => {
      const company = await kit.newCompany("Bind others");
      const driver = await kit.newDriver(company, "Водитель");
      const office = await kit.member(company.id, "office", "Офис два");
      const chatId = kit.newGroup();
      const updates = await kit.count("telegram_updates");
      for (const from of [await kit.telegramIdOf(company.ownerUserId), driver.telegramId, office.telegramId, 555_000_111]) {
        await kit.say(chatId, from, "/bind");
      }
      expect((await kit.settings(company.id)).group).toBeNull();
      expect(app.telegram.calls).toEqual([]);
      expect(await kit.count("telegram_updates")).toBe(updates);
    });

    it("does nothing for an admin whose access was closed", async () => {
      const company = await kit.newCompany("Bind closed");
      const second = await kit.member(company.id, "admin", "Бывший админ");
      await kit.ok(await patchJson(app, `/api/members/${second.userId}`, { isActive: false }, company.admin));
      const chatId = kit.newGroup();
      await kit.say(chatId, second.telegramId, "/bind");
      expect((await kit.settings(company.id)).group).toBeNull();
      expect(app.telegram.calls).toEqual([]);
    });

    it("hears nothing else in a group: a text, another command, a photo, a file from a driver", async () => {
      const company = await kit.newCompany("Bind silence");
      const admin = await kit.telegramIdOf(company.adminUserId);
      const driver = await kit.onRoad(company, "Молчун");
      const diesel = await kit.categoryId(company, "Дизель");
      await kit.spend(driver, diesel, { amountMinor: "10000", litersMilli: "50000", odometerKm: 1000 });
      app.telegram.reset();
      const chatId = kit.newGroup();
      const attachments = await kit.count("attachments");
      for (const content of [{ text: "привет" }, { text: "/start" }, { text: "/bind now please" }, { text: "bind" }, { text: " /bind" }]) {
        await kit.say(chatId, admin, String(content.text));
      }
      // A photo in the group, from the driver who has an expense waiting: the group is not where proofs are taken.
      expect((await deliver(app, update({ from: driver.telegramId, chat: { id: chatId, type: "supergroup" } }, photo()))).status).toBe(200);
      expect((await kit.settings(company.id)).group).toBeNull();
      expect(app.telegram.calls).toEqual([]);
      expect(await kit.count("attachments")).toBe(attachments);
    });

    it("refuses a basic group, and says why", async () => {
      const company = await kit.newCompany("Bind basic");
      const chatId = kit.newGroup({ type: "group", isForum: false, botStatus: "member" });
      await kit.say(chatId, await kit.telegramIdOf(company.adminUserId), "/bind");
      expect((await kit.settings(company.id)).group).toBeNull();
      expect(app.telegram.messages.at(-1)!.text).toContain("Не привязано: это обычная группа");
    });

    it("binds a supergroup without topics, and says that everything will go to the main chat", async () => {
      const company = await kit.newCompany("Bind flat");
      const chatId = kit.newGroup({ isForum: false, botStatus: "member" });
      await kit.say(chatId, await kit.telegramIdOf(company.adminUserId), "/bind");
      expect(await kit.settings(company.id)).toMatchObject({ group: String(chatId), forum: false });
      expect(app.telegram.messages.at(-1)!.text).toContain("Тем в группе нет");
    });

    it("refuses a group with topics where the bot is no admin, or may not manage topics; and one where it may not write", async () => {
      const company = await kit.newCompany("Bind rights");
      const admin = await kit.telegramIdOf(company.adminUserId);
      const member = kit.newGroup({ botStatus: "member" });
      await kit.say(member, admin, "/bind");
      expect(app.telegram.messages.at(-1)!.text).toContain("бот должен быть администратором");
      const noRight = kit.newGroup({ botStatus: "administrator", canManageTopics: false });
      await kit.say(noRight, admin, "/bind");
      expect(app.telegram.messages.at(-1)!.text).toContain("нет права «Управление темами»");
      const muted = kit.newGroup({ isForum: false, botStatus: "restricted", canSendMessages: false });
      await kit.say(muted, admin, "/bind");
      expect((await kit.settings(company.id)).group).toBeNull();
      // The same group once the right is given: the command is sent again and works.
      app.telegram.group(noRight)!.canManageTopics = true;
      await kit.say(noRight, admin, "/bind");
      expect((await kit.settings(company.id)).group).toBe(String(noRight));
    });

    it("refuses a group that mirrors another company, and replaces the group of its own company", async () => {
      const [first, second] = [await kit.newCompany("Bind first"), await kit.newCompany("Bind second")];
      const chatId = await kit.bind(first);
      await kit.say(chatId, await kit.telegramIdOf(second.adminUserId), "/bind");
      expect((await kit.settings(second.id)).group).toBeNull();
      expect(app.telegram.messages.at(-1)!.text).toContain("уже привязана к другой компании");
      // The first company moves to another group: the topics of the old one are forgotten.
      const driver = await kit.onRoad(first, "Переезд");
      await app.query("UPDATE trucks SET telegram_thread_id = 41 WHERE id = $1", [driver.truckId]);
      await app.query("UPDATE company_settings SET telegram_cash_thread_id = 40 WHERE company_id = $1", [first.id]);
      const next = await kit.bind(first);
      expect(next).not.toBe(chatId);
      expect(await kit.settings(first.id)).toMatchObject({ group: String(next), cash_thread: null });
      expect(await kit.threadOf(driver.truckId)).toBeNull();
      // And the old group is free for the second company.
      await kit.bind(second, chatId);
    });

    it("handles a delivery of the same update once", async () => {
      const company = await kit.newCompany("Bind twice");
      const chatId = kit.newGroup();
      const body = await kit.say(chatId, await kit.telegramIdOf(company.adminUserId), "/bind");
      const said = app.telegram.messages.length;
      expect((await deliver(app, body)).status).toBe(200);
      expect(app.telegram.messages.length).toBe(said);
      expect(await kit.count("telegram_updates WHERE update_id = $1", [body.update_id])).toBe(1);
    });

    it("asks an admin of several companies which one, and binds the one named", async () => {
      const [one, two] = [await kit.newCompany("Bind many one"), await kit.newCompany("Bind many two")];
      const both = await kit.member(one.id, "admin", "Двойной");
      await app.admin.addMember(two.id, both.telegramId, "Двойной", "admin");
      const chatId = kit.newGroup();
      await kit.say(chatId, both.telegramId, "/bind");
      expect(app.telegram.messages.at(-1)!.text).toContain("Вы админ в нескольких компаниях");
      expect(app.telegram.messages.at(-1)!.text).toContain(`${two.id} (`);
      await kit.say(chatId, both.telegramId, "/bind 999999");
      expect(app.telegram.messages.at(-1)!.text).toContain("Такой компании у вас нет");
      await kit.say(chatId, both.telegramId, `/bind ${two.id}`);
      expect((await kit.settings(two.id)).group).toBe(String(chatId));
      expect((await kit.settings(one.id)).group).toBeNull();
    });

    it("skips what was waiting from before, and says how many events that was; binding the same group again skips nothing", async () => {
      const company = await kit.newCompany("Bind backlog");
      await kit.cashMove(company, "contributions");
      await kit.cashMove(company, "contributions");
      const chatId = kit.newGroup();
      await kit.say(chatId, await kit.telegramIdOf(company.adminUserId), "/bind");
      expect(app.telegram.messages.at(-1)!.text).toContain("Прежние события сюда не отправлены (2)");
      expect((await kit.outbox(company.id, "telegram")).map((row) => [row.status, row.error])).toEqual([
        ["skipped", "before_configured"],
        ["skipped", "before_configured"],
      ]);
      // The sheet is another channel: its rows wait as they did.
      expect((await kit.outbox(company.id, "sheets")).map((row) => row.status)).toEqual(["pending", "pending"]);
      await kit.cashMove(company, "contributions");
      await kit.say(chatId, await kit.telegramIdOf(company.adminUserId), "/bind");
      expect(app.telegram.messages.at(-1)!.text).not.toContain("Прежние события");
      expect((await kit.outbox(company.id, "telegram")).map((row) => row.status)).toEqual(["skipped", "skipped", "pending"]);
      await app.outbox.tick();
      expect(kit.groupSent(chatId).filter((item) => item.text?.startsWith("Взнос владельца"))).toHaveLength(1);
    });
  });

  describe("topics", () => {
    it("makes a topic per truck on first use, named by the plate, and a topic of the cash desk for what names no truck", async () => {
      const company = await kit.newCompany("Topics");
      const chatId = await kit.bind(company);
      const [first, second] = [await kit.onRoad(company, "Первый"), await kit.onRoad(company, "Второй")];
      const other = await kit.categoryId(company, "Другое");
      await kit.settle(company.id);
      app.telegram.reset();

      await kit.issued(company, first, { tripId: first.tripId });
      await kit.spend(first, other);
      await kit.spend(first, other);
      await kit.issued(company, second, { tripId: second.tripId });
      await kit.cashMove(company, "contributions");
      await kit.cashMove(company, "withdrawals", { amountMinor: "500" });
      await app.outbox.tick();

      const group = app.telegram.group(chatId)!;
      const names = [...group.topics.values()].map((topic) => topic.name).sort();
      expect(names).toEqual([first.plate, second.plate, "Касса"].sort());
      expect(app.telegram.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(3);
      const [firstThread, secondThread, cashThread] = [await kit.threadOf(first.truckId), await kit.threadOf(second.truckId), Number((await kit.settings(company.id)).cash_thread)];
      expect(group.topics.get(firstThread!)!.name).toBe(first.plate);
      expect(group.topics.get(secondThread!)!.name).toBe(second.plate);
      expect(group.topics.get(cashThread)!.name).toBe("Касса");
      const sent = kit.groupSent(chatId);
      // The issue and the confirmation of an advance of a trip, and the two expenses, in the topic of the truck.
      expect(sent.filter((item) => item.threadId === firstThread).map((item) => item.text!.split("\n")[0])).toEqual(["Аванс выдан", "Аванс подтверждён водителем", "Расход водителя", "Расход водителя"]);
      expect(sent.filter((item) => item.threadId === secondThread)).toHaveLength(2);
      expect(sent.filter((item) => item.threadId === cashThread).map((item) => item.text!.split("\n")[0])).toEqual(["Взнос владельца", "Изъятие владельца"]);
      // Every row is sent, and keeps the chat and the id of its message.
      const rows = await kit.outbox(company.id, "telegram");
      expect(rows.filter((row) => row.status === "pending")).toEqual([]);
      expect(rows.filter((row) => row.status === "sent").map((row) => row.ref)).toEqual(sent.map((item) => `${chatId}:${item.messageId}`));
    });

    it("sends everything to the main chat of a group without topics", async () => {
      const company = await kit.newCompany("Flat");
      const chatId = await kit.bind(company, kit.newGroup({ isForum: false, botStatus: "member" }));
      const driver = await kit.onRoad(company, "Плоский");
      await kit.settle(company.id);
      app.telegram.reset();
      await kit.issued(company, driver, { tripId: driver.tripId });
      await kit.cashMove(company, "contributions");
      await app.outbox.tick();
      const sent = kit.groupSent(chatId);
      expect(sent).toHaveLength(3);
      expect(sent.every((item) => item.threadId === undefined)).toBe(true);
      expect(app.telegram.calls.filter((call) => call.method === "createForumTopic")).toEqual([]);
      // The truck is named in the text, as there is no topic to say it.
      expect(sent[0]!.text).toContain(`Фура: ${driver.plate}`);
    });

    it("makes the topic of a truck once when two workers run at the same time", async () => {
      const company = await kit.newCompany("Topic race");
      const chatId = await kit.bind(company);
      const driver = await kit.onRoad(company, "Гонщик");
      const other = await kit.categoryId(company, "Другое");
      await kit.settle(company.id);
      await kit.issued(company, driver, { tripId: driver.tripId, amountMinor: "900000" });
      for (let index = 0; index < 6; index++) await kit.spend(driver, other, { amountMinor: String(100 + index) });
      app.telegram.reset();
      app.telegram.delay(15);
      // A second process on the same database: an app of its own, with the same Telegram behind it.
      const twin = await startTestApp({ databaseUrl: app.databaseUrl });
      try {
        twin.setNow(NOON);
        const routed = app.telegram;
        // Both apps talk to one Telegram: the twin's worker is pointed at the first app's stub.
        Object.assign(twin.telegram, { fetch: routed.fetch.bind(routed) });
        await Promise.all([app.outbox.tick(), twin.outbox.tick(), app.outbox.tick(), twin.outbox.tick()]);
        await app.outbox.tick();
      } finally {
        app.telegram.delay(0);
        await twin.close();
      }
      expect([...app.telegram.group(chatId)!.topics.values()].map((topic) => topic.name)).toEqual([driver.plate]);
      const sent = kit.groupSent(chatId);
      // Eight events, each once, in the order they happened.
      expect(sent.map((item) => item.text!.split("\n")[0])).toEqual(["Аванс выдан", "Аванс подтверждён водителем", ...Array.from({ length: 6 }, () => "Расход водителя")]);
      expect(sent.slice(2).map((item) => /Сумма: (\S+)/.exec(item.text!)![1])).toEqual(["1.00", "1.01", "1.02", "1.03", "1.04", "1.05"]);
    });

    it("makes a deleted topic again, once, and sends the message there", async () => {
      const company = await kit.newCompany("Topic gone");
      const chatId = await kit.bind(company);
      const driver = await kit.onRoad(company, "Удалённый");
      const other = await kit.categoryId(company, "Другое");
      await kit.settle(company.id);
      await kit.issued(company, driver, { tripId: driver.tripId });
      await app.outbox.tick();
      const before = (await kit.threadOf(driver.truckId))!;
      app.telegram.deleteTopic(chatId, before);
      app.telegram.reset();

      await kit.spend(driver, other);
      await app.outbox.tick();

      const after = (await kit.threadOf(driver.truckId))!;
      expect(after).not.toBe(before);
      expect(app.telegram.calls.map((call) => call.method)).toEqual(["sendMessage", "createForumTopic", "sendMessage"]);
      expect(kit.groupSent(chatId)).toMatchObject([{ threadId: after }]);
      expect((await kit.outbox(company.id, "telegram")).at(-1)).toMatchObject({ status: "sent", attempts: 1 });
    });

    it("holds the lane, with a code the admin sees, when the bot may no longer make topics; and goes on when it may", async () => {
      const company = await kit.newCompany("Topic rights");
      const chatId = await kit.bind(company);
      await kit.settle(company.id);
      app.telegram.group(chatId)!.canManageTopics = false;
      await kit.cashMove(company, "contributions");
      await kit.cashMove(company, "contributions");
      await app.outbox.tick();
      expect((await kit.outbox(company.id, "telegram")).slice(-2)).toMatchObject([
        { status: "pending", error: "no_topic_rights", attempts: 1 },
        { status: "pending", error: null, attempts: 0 },
      ]);
      const status = await kit.ok<{ telegram: { problem: string | null; pending: number } }>(await get(app, "/api/mirrors/status", company.admin));
      expect(status.telegram).toMatchObject({ problem: "no_topic_rights", pending: 2 });
      app.telegram.group(chatId)!.canManageTopics = true;
      app.setNow(new Date(NOON.getTime() + 16_000));
      await app.outbox.tick();
      expect((await kit.outbox(company.id, "telegram")).slice(-2).map((row) => row.status)).toEqual(["sent", "sent"]);
    });
  });

  describe("what an event says", () => {
    /** The message the group got for a document: the one whose row of the queue carries its id. */
    const textOf = async (company: Company, chatId: number, documentId: string, event = "created"): Promise<string> => {
      const row = (await kit.outbox(company.id, "telegram")).find((item) => item.document_id === documentId && item.event === event)!;
      expect(row, `${event} of ${documentId}`).toMatchObject({ status: "sent" });
      return kit.groupSent(chatId).find((item) => `${chatId}:${item.messageId}` === row.ref)!.text!;
    };

    for (const language of ["ru", "uz"] as const) {
      it(`every kind of event, in ${language}: who, what, the amount in its currency and in dollars, the category, the trip, the client, the date when it is not today`, async () => {
        const company = await kit.newCompany(`Texts ${language}`);
        await kit.ok(await patchJson(app, "/api/company-settings", { lang: language }, company.admin));
        const chatId = await kit.bind(company);
        const driver = await kit.onRoad(company, "Алишер");
        const [diesel, insurance, office] = [await kit.categoryId(company, "Дизель"), await kit.categoryId(company, "Страховка"), await kit.categoryId(company, "Связь и офис")];
        const clientId = await kit.newClient(company, "ООО Клиент");
        await kit.settle(company.id);
        app.telegram.reset();
        const ru = language === "ru";

        const contribution = await kit.cashMove(company, "contributions", { amountMinor: "500000" });
        const withdrawal = await kit.cashMove(company, "withdrawals", { amountMinor: "10000", currency: "USD" });
        const advance = await kit.issued(company, driver, { tripId: driver.tripId, currency: "UZS", amountMinor: "640000000", docDate: "2026-11-20" });
        const fuel = await kit.spend(driver, diesel, { currency: "UZS", amountMinor: "128000000", litersMilli: "50000", odometerKm: 100200 });
        const exchange = await kit.exchange(driver, { fromCurrency: "UZS", fromAmountMinor: "128000000", toCurrency: "RUB", toAmountMinor: "950000" });
        const loadId = await kit.newLoad(company, driver.tripId, { amountMinor: "150000" });
        const load = (await app.query<{ document: string; client: string }>("SELECT l.accrual_document_id AS document, c.name AS client FROM loads l JOIN clients c ON c.id = l.client_id WHERE l.id = $1", [loadId]))[0]!;
        const payment = await kit.pay(company, clientId, { receivedCurrency: "UZS", receivedAmountMinor: "128000000", settledCurrency: "USD", settledAmountMinor: "10000" });
        const officeExpense = await kit.cashExpense(company, office, { amountMinor: "2500" });
        const truckExpense = await kit.cashExpense(company, insurance, { scope: "truck", truckId: driver.truckId, amountMinor: "30000" });
        const back = await kit.giveBack(company, driver.id, { currency: "UZS", amountMinor: "12800000" });
        await kit.ok(await kit.closeMine(driver.cookie, 101_500));
        const confirmed = await kit.confirmed(company, driver.tripId, { salaryMinor: "30000" });
        const payout = await kit.payout(company, driver.id, { amountMinor: "10000" });
        const offset = await kit.offset(company, driver.id, { currency: "UZS", amountMinor: "12800000" });
        await app.outbox.tick();

        const said = async (documentId: string) => (await textOf(company, chatId, documentId)).split("\n");
        const who = ru ? "Внёс: Владелец" : "Kiritdi: Владелец";

        expect(await said(contribution.id)).toEqual([ru ? "Взнос владельца" : "Egasining kiritmasi", `${ru ? "Сумма" : "Summa"}: 5 000.00 USD`, who]);
        expect((await said(withdrawal.id))[0]).toBe(ru ? "Изъятие владельца" : "Egasi kassadan oldi");

        // The advance: in its currency and in dollars, with the driver, the trip and its truck, and the day it is dated (not today).
        expect(await said(advance.documentId)).toEqual([
          ru ? "Аванс выдан" : "Avans berildi",
          `${ru ? "Сумма" : "Summa"}: 6 400 000.00 UZS (≈ 512.00 USD)`,
          `${ru ? "Водитель" : "Haydovchi"}: Алишер`,
          `${ru ? "Рейс" : "Reys"}: №${driver.tripNumber}`,
          `${ru ? "Фура" : "Fura"}: ${driver.plate}`,
          `${ru ? "Дата" : "Sana"}: 20.11.2026`,
          who,
        ]);
        const confirm = await said(advance.confirmId);
        expect(confirm[0]).toBe(ru ? "Аванс подтверждён водителем" : "Avansni haydovchi tasdiqladi");
        expect(confirm).toContain(`${ru ? "Внёс" : "Kiritdi"}: Алишер`);

        // The expense of the driver: the category with its parent, in the language of the company.
        expect(await said(fuel.documentId)).toEqual([
          ru ? "Расход водителя" : "Haydovchi xarajati",
          `${ru ? "Сумма" : "Summa"}: 1 280 000.00 UZS (≈ 100.00 USD)`,
          `${ru ? "Категория: Топливо · Дизель" : "Toifa: Yoqilgʻi · Dizel"}`,
          `${ru ? "Водитель" : "Haydovchi"}: Алишер`,
          `${ru ? "Рейс" : "Reys"}: №${driver.tripNumber}`,
          `${ru ? "Фура" : "Fura"}: ${driver.plate}`,
          `${ru ? "Внёс" : "Kiritdi"}: Алишер`,
        ]);

        const swapped = await said(exchange.documentId);
        expect(swapped[0]).toBe(ru ? "Обмен валюты" : "Valyuta ayirboshlash");
        expect(swapped).toContain(`${ru ? "Отдал" : "Berdi"}: 1 280 000.00 UZS (≈ 100.00 USD)`);
        expect(swapped).toContain(`${ru ? "Получил" : "Oldi"}: 9 500.00 RUB`);

        const accrued = await said(load.document);
        expect(accrued[0]).toBe(ru ? "Начислен груз" : "Yuk hisoblandi");
        expect(accrued).toContain(`${ru ? "Сумма" : "Summa"}: 1 500.00 USD`);
        expect(accrued).toContain(`${ru ? "Клиент" : "Mijoz"}: ${load.client}`);

        // A payment in another currency than the debt: what came in, and what debt it closed.
        const paid = await said(payment.documentId);
        expect(paid[0]).toBe(ru ? "Приход от клиента" : "Mijozdan tushum");
        expect(paid).toContain(`${ru ? "Получено" : "Olindi"}: 1 280 000.00 UZS (≈ 100.00 USD)`);
        expect(paid).toContain(`${ru ? "Закрыто долга" : "Qarzdan yopildi"}: 100.00 USD`);
        expect(paid).toContain(`${ru ? "Клиент" : "Mijoz"}: ООО Клиент`);

        expect((await said(officeExpense.id))[0]).toBe(ru ? "Расход из кассы" : "Kassadan xarajat");
        expect(await said(truckExpense.id)).toContain(`${ru ? "Фура" : "Fura"}: ${driver.plate}`);
        expect((await said(back.documentId))[0]).toBe(ru ? "Возврат в кассу от водителя" : "Haydovchidan kassaga qaytarildi");

        const salary = await said(confirmed.answer.salaryDocumentId!);
        expect(salary[0]).toBe(ru ? "Зарплата начислена" : "Ish haqi hisoblandi");
        expect(salary).toContain(`${ru ? "Сумма" : "Summa"}: 300.00 USD`);
        expect(salary).toContain(`${ru ? "Водитель" : "Haydovchi"}: Алишер`);
        expect((await said(payout.documentId))[0]).toBe(ru ? "Зарплата выплачена из кассы" : "Ish haqi kassadan toʻlandi");
        expect((await said(offset.documentId))[0]).toBe(ru ? "Зарплата зачтена из кошелька" : "Ish haqi hamyondan hisobga olindi");

        // The trip closed: one message in the topic of the truck, with the kilometres and the count of expenses.
        const closing = (await kit.outbox(company.id, "telegram")).find((row) => row.event === "trip_closed")!;
        const closed = kit.groupSent(chatId).find((item) => `${chatId}:${item.messageId}` === closing.ref)!;
        expect(closed.threadId).toBe(await kit.threadOf(driver.truckId));
        expect(closed.text!.split("\n")).toEqual([
          ru ? `Рейс №${driver.tripNumber} закрыт водителем` : `№${driver.tripNumber} reysni haydovchi yopdi`,
          `${ru ? "Водитель" : "Haydovchi"}: Алишер`,
          `${ru ? "Фура" : "Fura"}: ${driver.plate}`,
          `${ru ? "Пробег" : "Bosib oʻtilgan yoʻl"}: 1 500 ${ru ? "км" : "km"}`,
          `${ru ? "Расходов" : "Xarajatlar soni"}: 1`,
        ]);

        // Nothing is left waiting, nothing failed, and no message was sent with a parse mode.
        expect((await kit.outbox(company.id, "telegram")).filter((row) => row.status !== "sent" && row.error !== "before_test")).toEqual([]);
        if (language === "uz") for (const item of kit.groupSent(chatId)) expect(item.text!.replace(/Алишер|Владелец|ООО Клиент|Клиент \d+|Касса/g, ""), item.text).not.toMatch(/[А-Яа-яЁё]/);
      });
    }

    it("values the money of a document in dollars by the money itself, not by what the document adds up to with its exchange difference", async () => {
      const company = await kit.newCompany("Valued");
      const chatId = await kit.bind(company);
      const sheetId = await kit.nameSheet(company);
      const clientId = await kit.newClient(company, "ООО Курс");
      await kit.settle(company.id);
      // 1 280 000.00 sums are 100.00 dollars today. The client is forgiven a dollar: they close 101.00 of his debt.
      const more = await kit.pay(company, clientId, { receivedCurrency: "UZS", receivedAmountMinor: "128000000", settledCurrency: "USD", settledAmountMinor: "10100" });
      // And the other way: they close 99.00.
      const less = await kit.pay(company, clientId, { receivedCurrency: "UZS", receivedAmountMinor: "128000000", settledCurrency: "USD", settledAmountMinor: "9900" });
      await app.outbox.tick();
      for (const [payment, settled] of [
        [more, "101.00"],
        [less, "99.00"],
      ] as const) {
        const said = (await textOf(company, chatId, payment.documentId)).split("\n");
        expect(said).toContain("Получено: 1 280 000.00 UZS (≈ 100.00 USD)");
        expect(said).toContain(`Закрыто долга: ${settled} USD`);
        const row = app.google.rows(sheetId)!.find((cells) => cells.at(-1) === payment.documentId)!;
        expect([row[8], row[9], row[10], row[11]]).toEqual(["1280000", "UZS", "12800", "100"]);
      }
    });

    it("a revaluation says what the balances gained or lost as one figure with its sign, in the group and in the sheet", async () => {
      const company = await kit.newCompany("Revalued");
      const chatId = await kit.bind(company);
      const sheetId = await kit.nameSheet(company);
      const driver = await kit.onRoad(company, "Курсы");
      // 12 500 000.00 sums handed at 12 500 (1 000.00 dollars) are worth 976.56 at today's 12 800: 23.44 lost.
      await kit.issued(company, driver, { tripId: driver.tripId, currency: "UZS", amountMinor: "1250000000", docDate: "2026-11-20" });
      // 10 000.00 roubles handed at 100 (100.00 dollars) are worth 105.26 at today's 95: 5.26 gained.
      await kit.issued(company, driver, { tripId: driver.tripId, currency: "RUB", amountMinor: "1000000", docDate: "2026-10-01" });
      await kit.ok(await kit.closeMine(driver.cookie));
      await kit.settle(company.id);
      const { answer } = await kit.confirmed(company, driver.tripId);
      await app.outbox.tick();
      // One figure: the two together, 18.18 lost. Not the 23.44 that the debits of the document add up to.
      expect((await textOf(company, chatId, answer.revaluationDocumentId!)).split("\n")).toEqual(["Переоценка остатка", "Курсовая разница: -18.18 USD", "Водитель: Курсы", "Внёс: Владелец"]);
      const row = app.google.rows(sheetId)!.find((cells) => cells.at(-1) === answer.revaluationDocumentId)!;
      expect([row[2], row[5], row[8], row[11], row[12]]).toEqual(["Переоценка остатка", "Курсы", "", "-18.18", "действует"]);

      // A gain alone is told as a gain.
      const lucky = await kit.onRoad(company, "Удача");
      await kit.issued(company, lucky, { tripId: lucky.tripId, currency: "RUB", amountMinor: "1000000", docDate: "2026-10-01" });
      await kit.ok(await kit.closeMine(lucky.cookie));
      const gained = await kit.confirmed(company, lucky.tripId);
      await app.outbox.tick();
      expect((await textOf(company, chatId, gained.answer.revaluationDocumentId!)).split("\n")[1]).toBe("Курсовая разница: +5.26 USD");
    });

    it("a correction is a reply to the message of the version it replaced, and says what changed; a cancellation is a reply that names the entry in full", async () => {
      const company = await kit.newCompany("Replies");
      const chatId = await kit.bind(company);
      const driver = await kit.onRoad(company, "Правщик");
      const [food, other] = [await kit.categoryId(company, "Питание"), await kit.categoryId(company, "Другое")];
      await kit.settle(company.id);
      await kit.issued(company, driver, { tripId: driver.tripId });
      const expense = await kit.spend(driver, food, { amountMinor: "1000" });
      await app.outbox.tick();
      const original = kit.groupSent(chatId).at(-1)!;
      expect(original.text).toContain("Сумма: 10.00 USD");
      app.telegram.reset();

      // The driver corrects the amount and the category; then again; then cancels.
      const second = kit.expenseEdit(expense, { amountMinor: "1500", categoryId: other });
      await kit.ok(await kit.putExpense(driver.cookie, expense.id, second));
      await app.outbox.tick();
      const corrected = kit.groupSent(chatId);
      expect(corrected).toHaveLength(1);
      expect(corrected[0]).toMatchObject({ replyTo: original.messageId, threadId: original.threadId });
      expect(corrected[0]!.text!.split("\n")).toEqual([
        "Исправлено: Расход водителя",
        "Сумма: 10.00 USD → 15.00 USD",
        "Категория: Питание → Другое",
        "Водитель: Правщик",
        `Рейс: №${driver.tripNumber}`,
        `Фура: ${driver.plate}`,
        "Исправил: Правщик",
      ]);
      // The "hidden" of the replaced version sent nothing, and is done.
      const rows = await kit.outbox(company.id, "telegram");
      expect(rows.find((row) => row.event === "hidden" && row.document_id === expense.documentId)).toMatchObject({ status: "sent", ref: null });

      const third = { ...second, documentId: uuid(), currentDocumentId: second.documentId, amountMinor: "1700" };
      await kit.ok(await kit.putExpense(driver.cookie, expense.id, third));
      await kit.ok(await kit.cancelExpense(driver.cookie, expense.id, third.documentId));
      await app.outbox.tick();
      const [again, cancelled] = kit.groupSent(chatId).slice(1);
      // The second correction answers the first one; the cancellation answers the last version.
      expect(again).toMatchObject({ replyTo: corrected[0]!.messageId });
      expect(again!.text).toContain("Сумма: 15.00 USD → 17.00 USD");
      expect(cancelled).toMatchObject({ replyTo: again!.messageId, threadId: original.threadId });
      expect(cancelled!.text!.split("\n")).toEqual(["Отменено: Расход водителя", "Сумма: 17.00 USD", "Категория: Другое", "Водитель: Правщик", `Рейс: №${driver.tripNumber}`, `Фура: ${driver.plate}`, "Отменил: Правщик"]);
    });

    it("a reply is sent with allow_sending_without_reply, and stands alone when the original never reached the group", async () => {
      const company = await kit.newCompany("Lonely reply");
      const driver = await kit.onRoad(company, "Одинокий");
      const food = await kit.categoryId(company, "Питание");
      await kit.issued(company, driver, { tripId: driver.tripId });
      const expense = await kit.spend(driver, food);
      // The group is bound after the expense: its message was never sent.
      const chatId = await kit.bind(company);
      app.telegram.reset();
      await kit.ok(await kit.cancelExpense(driver.cookie, expense.id, expense.documentId));
      const seen: Array<Record<string, unknown>> = [];
      const real = app.telegram.fetch;
      app.telegram.fetch = (input, init) => {
        if (String(input).endsWith("/sendMessage")) seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return real.call(app.telegram, input, init);
      };
      try {
        await app.outbox.tick();
        expect(kit.groupSent(chatId)).toMatchObject([{ replyTo: undefined }]);
        expect(kit.groupSent(chatId)[0]!.text).toContain("Отменено: Расход водителя");
        expect(seen[0]).not.toHaveProperty("parse_mode");
        expect(seen[0]).not.toHaveProperty("reply_parameters");
        // With an original: the reply names it and may be sent without it.
        const next = await kit.spend(driver, food);
        await app.outbox.tick();
        await kit.ok(await kit.cancelExpense(driver.cookie, next.id, next.documentId));
        await app.outbox.tick();
        expect(seen.at(-1)!.reply_parameters).toEqual({ message_id: kit.groupSent(chatId).at(-2)!.messageId, allow_sending_without_reply: true });
      } finally {
        app.telegram.fetch = real;
      }
    });

    it("answers a message only in the group it was sent to: after another group is bound, a cancellation, a correction and a proof are no replies to messages of the old one", async () => {
      const company = await kit.newCompany("Reply rebound");
      const first = await kit.bind(company);
      const driver = await kit.onRoad(company, "Переезд");
      const [office, food] = [await kit.categoryId(company, "Связь и офис"), await kit.newCategory(company, { allowDriver: true, scopeTrip: true, proof: "photo" }, "С фото")];
      await kit.issued(company, driver, { tripId: driver.tripId });
      await kit.settle(company.id);
      const cancelled = await kit.cashExpense(company, office, { amountMinor: "2500" });
      const corrected = await kit.cashExpense(company, office, { amountMinor: "3100" });
      const proven = await kit.spend(driver, food);
      await app.outbox.tick();
      const old = kit.groupSent(first).slice(-3);
      expect(old.map((item) => item.text!.split("\n")[0])).toEqual(["Расход из кассы", "Расход из кассы", "Расход водителя"]);
      // The rows say where their messages went.
      expect((await kit.outbox(company.id, "telegram")).filter((row) => row.status === "sent").map((row) => row.ref)).toEqual(old.map((item) => `${first}:${item.messageId}`));

      // Another group, which has messages of its own under the very same ids (the ids of a group start anew).
      const second = await kit.bind(company, kit.newGroup());
      app.telegram.reset();
      await kit.ok(await fetch(`${app.baseUrl}/api/cash/documents/${cancelled.id}/cancel`, { method: "POST", headers: { cookie: company.owner } }));
      const { expenseId, ...fields } = corrected;
      await kit.ok(await putJson(app, `/api/cash/expenses/${expenseId}`, { ...fields, id: uuid(), amountMinor: "3200" }, company.owner));
      expect((await deliver(app, update({ from: driver.telegramId }, photo("rebound-photo")))).status).toBe(200);
      expect(await app.outbox.tick()).toMatchObject({ failed: 0, retried: 0 });
      const now = kit.groupSent(second);
      expect(now.map((item) => item.text?.split("\n")[0] ?? item.file?.kind)).toEqual(["Отменено: Расход из кассы", "Исправлено: Расход из кассы", "photo"]);
      // Nothing answers a message of the first group; each stands alone, and reads alone.
      expect(now.map((item) => item.replyTo)).toEqual([undefined, undefined, undefined]);
      expect(kit.groupSent(first)).toEqual([]);
      expect(proven.documentId).not.toBe(cancelled.id);

      // What was sent to the second group is answered there as always.
      const next = await kit.cashExpense(company, office, { amountMinor: "4100" });
      await app.outbox.tick();
      await kit.ok(await fetch(`${app.baseUrl}/api/cash/documents/${next.id}/cancel`, { method: "POST", headers: { cookie: company.owner } }));
      await app.outbox.tick();
      const [entry, cancellation] = kit.groupSent(second).slice(-2);
      expect(cancellation).toMatchObject({ replyTo: entry!.messageId });
    });

    it("says nothing of an entry whose turn comes after the group has read of its cancellation or its correction", async () => {
      const company = await kit.newCompany("Late entry");
      const chatId = await kit.bind(company);
      const office = await kit.categoryId(company, "Связь и офис");
      await kit.settle(company.id);
      app.telegram.reset();
      const cancelled = await kit.cashExpense(company, office, { amountMinor: "2500" });
      const corrected = await kit.cashExpense(company, office, { amountMinor: "3100" });
      const standing = await kit.cashExpense(company, office, { amountMinor: "4100" });
      // Telegram refused the three for what they are until they were given up: the lane went on without them.
      await app.query("UPDATE outbox_messages SET status = 'failed', last_error = 'refused', attempts = 5 WHERE company_id = $1 AND channel = 'telegram' AND status = 'pending'", [company.id]);
      await kit.ok(await fetch(`${app.baseUrl}/api/cash/documents/${cancelled.id}/cancel`, { method: "POST", headers: { cookie: company.owner } }));
      const { expenseId, ...fields } = corrected;
      await kit.ok(await putJson(app, `/api/cash/expenses/${expenseId}`, { ...fields, id: uuid(), amountMinor: "3200" }, company.owner));
      await app.outbox.tick();
      // The cancellation names the entry in full, and the correction says what it was and what it is.
      expect(kit.groupSent(chatId).map((item) => item.text!.split("\n").slice(0, 2).join(" | "))).toEqual(["Отменено: Расход из кассы | Сумма: 25.00 USD", "Исправлено: Расход из кассы | Сумма: 31.00 USD → 32.00 USD"]);

      // The admin sends what was given up. The two entries the group has read the end of are not told as new ones
      // that stand; the one that stands is told.
      await kit.ok(await postJson(app, "/api/mirrors/retry", { channel: "telegram" }, company.admin));
      expect(await app.outbox.tick()).toMatchObject({ failed: 0, retried: 0 });
      expect(kit.groupSent(chatId).slice(2).map((item) => item.text!.split("\n").slice(0, 2).join(" | "))).toEqual(["Расход из кассы | Сумма: 41.00 USD"]);
      const rows = (await kit.outbox(company.id, "telegram")).filter((row) => row.event === "created" && row.error !== "before_test");
      expect(rows.map((row) => [row.document_id === standing.id, row.status, row.ref === null])).toEqual([
        [false, "sent", true],
        [false, "sent", true],
        [true, "sent", false],
        [false, "sent", false],
      ]);
    });

    it("a confirmation of an advance taken back, and an advance cancelled, are told as cancellations", async () => {
      const company = await kit.newCompany("Unconfirm");
      const chatId = await kit.bind(company);
      const driver = await kit.onRoad(company, "Передумал");
      await kit.settle(company.id);
      const advance = await kit.issued(company, driver, { tripId: driver.tripId });
      await app.outbox.tick();
      const [issue, confirm] = kit.groupSent(chatId).slice(-2);
      await kit.ok(await kit.unconfirm(company.admin, advance.id));
      await kit.ok(await kit.cancelAdvance(company.owner, advance.id));
      await app.outbox.tick();
      const [unconfirmed, cancelled] = kit.groupSent(chatId).slice(-2);
      expect(unconfirmed).toMatchObject({ replyTo: confirm!.messageId });
      expect(unconfirmed!.text!.split("\n")[0]).toBe("Отменено: Аванс подтверждён водителем");
      expect(unconfirmed!.text).toContain("Отменил: Админ");
      expect(cancelled).toMatchObject({ replyTo: issue!.messageId });
      expect(cancelled!.text!.split("\n")[0]).toBe("Отменено: Аванс выдан");
    });
  });

  describe("proofs", () => {
    it("forwards a photo, a video and a video note by their file ids, as replies to the message of the expense, in its topic", async () => {
      const company = await kit.newCompany("Proofs mirror");
      const chatId = await kit.bind(company);
      const driver = await kit.onRoad(company, "Доказчик");
      const diesel = await kit.categoryId(company, "Дизель");
      await kit.settle(company.id);
      await kit.issued(company, driver, { tripId: driver.tripId });
      const expense = await kit.spend(driver, diesel, { amountMinor: "10000", litersMilli: "50000", odometerKm: 100100 });
      await app.outbox.tick();
      const about = kit.groupSent(chatId).at(-1)!;
      app.telegram.reset();

      // Each as an answer to the message the bot asked with: the further files of an expense that has its proof already.
      const prompt = Number((await app.query<{ prompt: string }>("SELECT bot_prompt_message_id::text AS prompt FROM expenses WHERE id = $1", [expense.id]))[0]!.prompt);
      for (const content of [photo("mirror-photo"), video("mirror-video"), videoNote("mirror-note")]) {
        expect((await deliver(app, update({ from: driver.telegramId, replyTo: prompt }, content))).status).toBe(200);
      }
      await app.outbox.tick();

      const files = app.telegram.files.filter((file) => file.chatId === String(chatId));
      expect(files.map((file) => [file.kind, file.fileId, file.replyTo, file.threadId])).toEqual([
        ["photo", "mirror-photo-l", about.messageId, about.threadId],
        ["video", "mirror-video", about.messageId, about.threadId],
        ["video_note", "mirror-note", about.messageId, about.threadId],
      ]);
      expect(files[0]!.caption).toBe("Фото к расходу · Топливо · Дизель · 100.00 USD");
      expect(files[1]!.caption).toContain("Видео к расходу");
      // A video note has no caption in the Bot API.
      expect(files[2]!.caption).toBeUndefined();
      // Nothing was downloaded and nothing uploaded: three sends by id, and the bot's answers to the driver.
      expect(app.telegram.calls.map((call) => call.method).filter((method) => method !== "sendMessage")).toEqual(["sendPhoto", "sendVideo", "sendVideoNote"]);
      expect(app.telegram.photos).toEqual([]);
      const proofs = (await kit.outbox(company.id, "telegram")).filter((row) => row.event === "proof_added");
      expect(proofs.map((row) => [row.status, row.ref, row.document_id])).toEqual(files.map((file) => ["sent", `${file.chatId}:${file.messageId}`, expense.documentId]));
    });
  });

  describe("pacing", () => {
    it("sends a backlog of 100 messages at 20 a minute at most, and loses none", async () => {
      const paced = await startTestApp({ mirrorPacing: { group: { capacity: 5, refillMs: 4_000 } } });
      try {
        paced.setNow(NOON);
        const own = mirrorsKit(paced);
        const company = await own.newCompany("Paced");
        const chatId = await own.bind(company);
        await own.settle(company.id);
        for (let index = 0; index < 100; index++) await own.cashMove(company, "contributions", { amountMinor: String(1000 + index) });
        paced.telegram.reset();

        // The clock moves a second at a time; the worker looks at the queue at every step, as its timer would.
        const times: number[] = [];
        let clock = NOON.getTime();
        for (let step = 0; step < 600 && times.length < 100; step++) {
          paced.setNow(new Date(clock));
          await paced.outbox.tick();
          while (times.length < own.groupSent(chatId).length) times.push(clock);
          clock += 1_000;
        }
        expect(times).toHaveLength(100);
        // In any minute, 20 at most.
        for (const [index, at] of times.entries()) {
          const within = times.filter((other, position) => position >= index && other < at + 60_000).length;
          expect(within, `from the message ${index + 1}`).toBeLessThanOrEqual(20);
        }
        // Five at once, then one every four seconds: the hundredth after (100 - 5) * 4 seconds.
        expect(times[4]).toBe(NOON.getTime());
        expect(times[99]! - times[0]!).toBe(95 * 4_000);
        // In the order of the events, each once, and none counted as a failed try.
        expect(own.groupSent(chatId).map((item) => /Сумма: (\S+)/.exec(item.text!)![1])).toEqual(Array.from({ length: 100 }, (_, index) => `${10 + Math.floor(index / 100)}.${String(index % 100).padStart(2, "0")}`));
        expect((await own.outbox(company.id, "telegram")).filter((row) => row.status === "sent" && row.attempts === 1)).toHaveLength(100);
      } finally {
        await paced.close();
      }
    });

    it("honours the retry_after of a 429: nothing is sent to the group before it has passed", async () => {
      const company = await kit.newCompany("Flood");
      const chatId = await kit.bind(company);
      await kit.settle(company.id);
      await kit.cashMove(company, "contributions");
      await kit.cashMove(company, "contributions");
      app.telegram.reset();
      // The topic of the cash desk is made, then the message is refused.
      const real = app.telegram.fetch;
      let refused = false;
      app.telegram.fetch = (input, init) => {
        if (!refused && String(input).endsWith("/sendMessage")) {
          refused = true;
          return Promise.resolve(new Response(JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests: retry after 37", parameters: { retry_after: 37 } }), { status: 429, headers: { "content-type": "application/json" } }));
        }
        return real.call(app.telegram, input, init);
      };
      try {
        await app.outbox.tick();
        expect(kit.groupSent(chatId)).toEqual([]);
        expect((await kit.outbox(company.id, "telegram")).slice(-2)).toMatchObject([{ status: "pending", error: "rate_limited", attempts: 1 }, { status: "pending", attempts: 0 }]);
        app.setNow(new Date(NOON.getTime() + 36_000));
        await app.outbox.tick();
        expect(kit.groupSent(chatId)).toEqual([]);
        app.setNow(new Date(NOON.getTime() + 37_000));
        await app.outbox.tick();
        expect(kit.groupSent(chatId).length).toBeGreaterThanOrEqual(1);
      } finally {
        app.telegram.fetch = real;
      }
    });
  });

  describe("authorisation", () => {
    it("lets the admin alone read the status of the mirrors, send again and change the settings of the company", async () => {
      const company = await kit.newCompany("Mirror rights");
      const driver = await kit.newDriver(company, "Чужой");
      const calls: Array<[string, string, unknown]> = [
        ["GET", "/api/mirrors/status", undefined],
        ["POST", "/api/mirrors/retry", { channel: "telegram" }],
        ["POST", "/api/mirrors/send-skipped", { channel: "telegram", since: TODAY }],
        ["GET", "/api/company-settings", undefined],
        ["PATCH", "/api/company-settings", { lang: "uz" }],
      ];
      const call = (method: string, path: string, body: unknown, cookie?: string) => (method === "GET" ? get(app, path, cookie) : method === "PATCH" ? patchJson(app, path, body, cookie) : method === "PUT" ? putJson(app, path, body, cookie) : postJson(app, path, body, cookie));
      for (const [method, path, body] of calls) {
        await kit.refused(await call(method, path, body), 401, "unauthorized");
        for (const cookie of [company.owner, company.office, driver.cookie]) await kit.refused(await call(method, path, body, cookie), 403, "forbidden");
      }
      expect((await kit.settings(company.id)).lang).toBe("ru");
      for (const [method, path, body] of calls) expect((await call(method, path, body, company.admin)).status).toBe(200);
      expect((await kit.settings(company.id)).lang).toBe("uz");
      // A wrong channel, a day that is none, a setting that is none: bad requests.
      await kit.refused(await postJson(app, "/api/mirrors/retry", { channel: "onec" }, company.admin), 400, "bad_request");
      await kit.refused(await postJson(app, "/api/mirrors/send-skipped", { channel: "sheets", since: "2026-02-30" }, company.admin), 400, "bad_request");
      await kit.refused(await patchJson(app, "/api/company-settings", { lang: "en" }, company.admin), 400, "bad_request");
      await kit.refused(await patchJson(app, "/api/company-settings", { googleSheetId: "not a sheet" }, company.admin), 400, "bad_sheet_id");
      await kit.refused(await patchJson(app, "/api/company-settings", {}, company.admin), 400, "bad_request");
    });

    it("shows a company only its own queue, and sends again only its own rows", async () => {
      const [mine, theirs] = [await kit.newCompany("Mine"), await kit.newCompany("Theirs")];
      await kit.cashMove(theirs, "contributions");
      await app.query("UPDATE outbox_messages SET status = 'failed', last_error = 'refused' WHERE company_id = $1", [theirs.id]);
      const status = await kit.ok<{ telegram: { failed: number; pending: number }; sheets: { failed: number } }>(await get(app, "/api/mirrors/status", mine.admin));
      expect(status.telegram).toMatchObject({ failed: 0, pending: 0 });
      expect(await kit.ok(await postJson(app, "/api/mirrors/retry", { channel: "telegram" }, mine.admin))).toEqual({ requeued: 0 });
      expect(await kit.ok(await postJson(app, "/api/mirrors/send-skipped", { channel: "sheets", since: "2026-01-01" }, mine.admin))).toEqual({ requeued: 0 });
      expect((await kit.outbox(theirs.id)).map((row) => row.status)).toEqual(["failed", "failed"]);
    });
  });
});
