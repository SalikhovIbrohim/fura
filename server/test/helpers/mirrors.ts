import { expect } from "vitest";
import { NOON, TODAY, type Company, type Driver } from "./advances.js";
import { deliver, update } from "./bot.js";
import { closingKit } from "./closing.js";
import { postJson } from "./http.js";
import { uuid } from "./journal.js";
import type { TestApp } from "./test-app.js";

/**
 * What the tests of the mirrors and of the notifications share, on top of the kit of trips and salaries: a company
 * with a group and a sheet, the people the bot knows by their Telegram accounts, and what the queue says.
 */

export { NOON, TODAY };

export type OutboxLine = { id: string; channel: string; event: string; status: string; attempts: number; ref: string | null; error: string | null; document_id: string | null; trip_id: string | null; attachment: boolean };
export type Person = { userId: number; telegramId: number; cookie: string };

let nextGroupId = -1_002_000_000_000;

export function mirrorsKit(app: TestApp) {
  const kit = closingKit(app);
  const { ok } = kit;

  /** The Telegram account of a member, by the id of the user. */
  const telegramIdOf = async (userId: number): Promise<number> => Number((await app.query<{ telegram_id: string }>("SELECT telegram_id::text AS telegram_id FROM users WHERE id = $1", [userId]))[0]!.telegram_id);

  /** A group of the stub: a supergroup with topics where the bot is an admin who may manage them, unless said. */
  const newGroup = (group: Parameters<TestApp["telegram"]["addGroup"]>[1] = {}): number => {
    const chatId = nextGroupId--;
    app.telegram.addGroup(chatId, group);
    return chatId;
  };

  /** A message in a group, as Telegram delivers it to the webhook. */
  const say = async (chatId: number, from: number, text: string, extra: Record<string, unknown> = {}, type = app.telegram.group(chatId)?.type ?? "supergroup") => {
    const body = update({ from, chat: { id: chatId, type } }, { text, ...extra });
    const response = await deliver(app, body);
    expect(response.status).toBe(200);
    return body;
  };

  /** The admin of the company binds a group with the command /bind; answers the id of the group. */
  const bind = async (company: Company, chatId: number = newGroup()): Promise<number> => {
    await say(chatId, await telegramIdOf(company.adminUserId), "/bind");
    expect((await settings(company.id)).group).toBe(String(chatId));
    return chatId;
  };

  /** The admin names a Google sheet of the stub for the company; answers its id. */
  const nameSheet = async (company: Company, sheetId: string = app.google.newSheet()): Promise<string> => {
    const response = await fetch(`${app.baseUrl}/api/company-settings`, { method: "PATCH", headers: { "content-type": "application/json", cookie: company.admin }, body: JSON.stringify({ googleSheetId: sheetId }) });
    await ok(response);
    return sheetId;
  };

  const settings = async (companyId: number) =>
    (
      await app.query<{ group: string | null; forum: boolean; cash_thread: string | null; lang: string; sheet: string | null; due: number }>(
        "SELECT telegram_group_id::text AS \"group\", telegram_group_is_forum AS forum, telegram_cash_thread_id::text AS cash_thread, lang, google_sheet_id AS sheet, payment_due_days AS due FROM company_settings WHERE company_id = $1",
        [companyId],
      )
    )[0]!;

  /** The rows of the queue of a company, oldest first; of one channel when said. */
  const outbox = (companyId: number, channel?: "telegram" | "sheets") =>
    app.query<OutboxLine>(
      `SELECT id::text AS id, channel, event, status, attempts, external_ref AS ref, last_error AS error, document_id, trip_id::text AS trip_id, attachment_id IS NOT NULL AS attachment
         FROM outbox_messages o WHERE company_id = $1 AND ($2::text IS NULL OR channel = $2) ORDER BY o.id`,
      [companyId, channel ?? null],
    );

  /** Everything that waited in the queue before now is marked as sent to nobody: the test starts from a queue with nothing due. */
  const settle = (companyId: number) => app.query("UPDATE outbox_messages SET status = 'skipped', last_error = 'before_test' WHERE company_id = $1 AND status = 'pending'", [companyId]);

  /** The thread of a truck, as the table has it. */
  const threadOf = async (truckId: number): Promise<number | null> => {
    const thread = (await app.query<{ thread: string | null }>("SELECT telegram_thread_id::text AS thread FROM trucks WHERE id = $1", [truckId]))[0]!.thread;
    return thread === null ? null : Number(thread);
  };

  /** What the group got, in order: the text or the caption, the topic, the id and what it answers. */
  const groupSent = (chatId: number) => app.telegram.sent.filter((item) => item.chatId === String(chatId));

  /** A client and an income type of a company, for a payment. */
  const newClient = async (company: Company, name: string): Promise<number> => Number((await app.query<{ id: string }>("INSERT INTO clients (company_id, name) VALUES ($1, $2) RETURNING id", [company.id, name]))[0]!.id);
  const incomeType = async (company: Company): Promise<number> => Number((await app.query<{ id: string }>("SELECT id FROM income_types WHERE company_id = $1 ORDER BY id LIMIT 1", [company.id]))[0]!.id);

  /** A payment of a client: 100.00 dollars today unless said. */
  const pay = async (company: Company, clientId: number, changes: Record<string, unknown> = {}) => {
    const body = { id: uuid(), documentId: uuid(), clientId, incomeTypeId: await incomeType(company), docDate: TODAY, receivedCurrency: "USD", receivedAmountMinor: "10000", ...changes };
    await ok(await postJson(app, "/api/payments", body, company.owner), 201);
    return body;
  };

  /** Money of the owner into the cash desk, or out of it. */
  const cashMove = async (company: Company, what: "contributions" | "withdrawals" | "opening", changes: Record<string, unknown> = {}) => {
    const body = { id: uuid(), docDate: TODAY, currency: "USD", amountMinor: "100000", ...changes };
    await ok(await postJson(app, `/api/cash/${what}`, body, company.owner), 201);
    return body;
  };

  /** An expense from the cash desk: 20.00 dollars today on the company unless said. */
  const cashExpense = async (company: Company, categoryId: number, changes: Record<string, unknown> = {}) => {
    const body = { id: uuid(), expenseId: uuid(), docDate: TODAY, categoryId, scope: "company", currency: "USD", amountMinor: "2000", ...changes };
    await ok(await postJson(app, "/api/cash/expenses", body, company.owner), 201);
    return body;
  };

  /** A driver on the road on a trip of his own, with its truck. */
  const onRoad = async (company: Company, name: string): Promise<Driver & { tripId: number; tripNumber: number; truckId: number; plate: string }> => {
    const driver = await kit.newDriver(company, name);
    const trip = await kit.tripOnRoad(company, driver);
    return { ...driver, tripId: trip.id, tripNumber: trip.number, truckId: trip.truckId, plate: trip.plate };
  };

  /** The notifications of a company, oldest first: the three kinds an owner can switch off. What the steps of the work tell has a file of its own (notes.test.ts). */
  const notifications = (companyId: number) =>
    app.query<{ id: string; user_id: number; kind: string; status: string; error: string | null; trip_id: string | null; document_id: string | null; load_id: string | null; attempts: number }>(
      "SELECT id::text AS id, user_id::int AS user_id, kind, status, error, trip_id::text AS trip_id, document_id, load_id, attempts FROM notifications n WHERE company_id = $1 AND kind IN ('trip_closed', 'wallet_overdrawn', 'payment_overdue') ORDER BY n.id",
      [companyId],
    );

  /** The private messages the bot sent to a Telegram account, in order. */
  const privateTo = (telegramId: number) => app.telegram.messages.filter((message) => message.chatId === String(telegramId));

  return { ...kit, telegramIdOf, newGroup, say, bind, nameSheet, settings, outbox, settle, threadOf, groupSent, newClient, incomeType, pay, cashMove, cashExpense, onRoad, notifications, privateTo };
}
