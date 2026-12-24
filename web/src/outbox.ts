import { useSyncExternalStore } from "react";
import { ApiError, isApiError, isUnreachable, request } from "./api";

/**
 * What a driver entered where there is no connection (docs/spec.md, section 24). A mark, an expense, an exchange, a
 * request, "I paid" and a filling up are kept in the phone under the id their form made, and sent in the order they were made as
 * soon as the server answers. The same id twice is one entry on the server, so an answer that was lost on the way does
 * no harm. An entry the server refuses stays, with the reason, until the driver takes it away: nothing vanishes.
 *
 * What moves money between people or ends a trip ("received", "left", "finished", a correction, a cancellation) is not
 * kept: it needs the answer of the server at once.
 *
 * The entries belong to a person of a company: another one who signs in on the same phone does not see or send them.
 */

type NamedText = { nameRu: string; nameUz: string };

export type QueuedKind = "mark" | "expense" | "exchange" | "payment" | "money" | "coupons" | "fill" | "paid";
export type Queued = {
  id: string;
  kind: QueuedKind;
  path: string;
  body: Record<string, unknown>;
  madeAt: string;
  /** What the list calls it, when its kind does not say enough: the category. */
  name: NamedText | null;
  /** The money it is about, for the list and for what is left in the wallet. An exchange says its two in the body. */
  money: { currency: string; amountMinor: string } | null;
  /** The machine code the server refused it with; null while it waits. */
  refused: string | null;
};

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Send = (path: string, body: unknown) => Promise<unknown>;

/** What the queue does not ask again about: the entry was made on the road, and nobody is there to press a second time. */
const asKept = (kind: QueuedKind, body: Record<string, unknown>): Record<string, unknown> => {
  const { checked: _checked, ...rest } = body;
  return kind === "payment" ? rest : { ...rest, checked: true };
};

const isQueued = (value: unknown): value is Queued =>
  typeof value === "object" && value !== null && "id" in value && typeof value.id === "string" && "path" in value && typeof value.path === "string" && "body" in value && typeof value.body === "object" && value.body !== null;

export class Outbox {
  private items: readonly Queued[];
  private readonly listeners = new Set<() => void>();
  private sending: Promise<void> | null = null;
  /** Grows with every entry that has reached the server: the screens read themselves again. */
  sent = 0;

  constructor(
    private readonly key: string,
    private readonly storage: Store | null,
    private readonly send: Send = (path, body) => request("POST", path, body),
  ) {
    this.items = this.read();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly entries = (): readonly Queued[] => this.items;
  readonly sentCount = (): number => this.sent;
  waiting(): number {
    return this.items.filter((item) => item.refused === null).length;
  }

  /**
   * Sends an entry now, or keeps it when the server cannot be reached. What was kept before goes first: a mark made
   * later may not overtake an earlier one. A refusal of the server is thrown, for the form to show.
   */
  async deliver(entry: Omit<Queued, "madeAt" | "refused">, now: () => Date = () => new Date()): Promise<{ sent: true; answer: unknown } | { sent: false }> {
    if (this.waiting() > 0) await this.flush();
    if (this.waiting() === 0) {
      try {
        const answer = await this.send(entry.path, entry.body);
        this.sent++;
        this.tell();
        return { sent: true, answer };
      } catch (error) {
        if (!isUnreachable(error)) throw error;
      }
    }
    // Pressed twice: the entry stands in the queue once.
    if (!this.items.some((item) => item.id === entry.id)) this.keep([...this.items, { ...entry, body: asKept(entry.kind, entry.body), madeAt: now().toISOString(), refused: null }]);
    return { sent: false };
  }

  /** Sends what waits, one after another; stops where the connection ends. Called twice at once, it runs once. */
  flush(): Promise<void> {
    this.sending ??= this.run().finally(() => {
      this.sending = null;
    });
    return this.sending;
  }

  /** Takes an entry away: one the server refused, or one the driver changed his mind about. */
  drop(id: string): void {
    this.keep(this.items.filter((item) => item.id !== id));
  }

  private async run(): Promise<void> {
    for (;;) {
      const next = this.items.find((item) => item.refused === null);
      if (!next) return;
      try {
        await this.send(next.path, next.body);
        this.sent++;
        this.drop(next.id);
      } catch (error) {
        // No connection, or nobody is signed in: the entry waits for another time.
        if (isUnreachable(error) || isApiError(error, "unauthorized") || isApiError(error, "no_access")) return;
        this.keep(this.items.map((item) => (item.id === next.id ? { ...item, refused: error instanceof ApiError ? error.code : "unknown" } : item)));
      }
    }
  }

  private read(): Queued[] {
    try {
      const kept: unknown = JSON.parse(this.storage?.getItem(this.key) ?? "[]");
      return Array.isArray(kept) ? kept.filter(isQueued) : [];
    } catch {
      return [];
    }
  }

  private keep(items: readonly Queued[]): void {
    this.items = items;
    try {
      if (items.length === 0) this.storage?.removeItem(this.key);
      else this.storage?.setItem(this.key, JSON.stringify(items));
    } catch {
      // A phone that keeps nothing: the entries live as long as the app is open.
    }
    this.tell();
  }

  private tell(): void {
    this.listeners.forEach((listener) => listener());
  }
}

const outboxes = new Map<string, Outbox>();

/** The queue of a person of a company on this phone: one, however many screens ask. */
export function outboxOf(companyId: number, userId: number): Outbox {
  const key = `safar.outbox.${companyId}.${userId}`;
  let outbox = outboxes.get(key);
  if (!outbox) {
    let storage: Store | null = null;
    try {
      storage = localStorage;
    } catch {
      storage = null;
    }
    outboxes.set(key, (outbox = new Outbox(key, storage)));
  }
  return outbox;
}

/** The entries of a queue on a screen, and how many have been sent since the app opened. */
export function useOutbox(outbox: Outbox): { queued: readonly Queued[]; sent: number } {
  return { queued: useSyncExternalStore(outbox.subscribe, outbox.entries), sent: useSyncExternalStore(outbox.subscribe, outbox.sentCount) };
}
