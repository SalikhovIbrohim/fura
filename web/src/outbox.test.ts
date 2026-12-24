import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import { Outbox, type Queued } from "./outbox";

const entry = (id: string, changes: Partial<Queued> = {}) => ({ id, kind: "expense" as const, path: `/api/${id}`, body: { id, checked: false }, name: null, money: null, ...changes });
const noNetwork = () => new ApiError("network", 0);

/** A phone and a server: `online` is the connection, `refuse` what the server says no to. */
function world() {
  const kept = new Map<string, string>();
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) };
  const state = { online: true, refuse: {} as Record<string, string>, got: [] as Array<{ path: string; body: unknown }> };
  const send = async (path: string, body: unknown) => {
    if (!state.online) throw noNetwork();
    const code = state.refuse[path];
    if (code) throw new ApiError(code, 409);
    state.got.push({ path, body });
    return { ok: path };
  };
  return { kept, state, open: () => new Outbox("k", storage, send) };
}

describe("the queue of what was entered without a connection", () => {
  it("sends at once while there is a connection, and hands on the answer", async () => {
    const { state, kept, open } = world();
    expect(await open().deliver(entry("a"))).toEqual({ sent: true, answer: { ok: "/api/a" } });
    expect(state.got).toHaveLength(1);
    expect(kept.size).toBe(0);
  });

  it("keeps the entries over a restart and sends them in the order they were made, not asking again", async () => {
    const { state, kept, open } = world();
    state.online = false;
    const outbox = open();
    expect(await outbox.deliver(entry("a"))).toEqual({ sent: false });
    await outbox.deliver(entry("b", { kind: "payment" }));
    // The same form pressed twice.
    await outbox.deliver(entry("a"));
    expect(outbox.waiting()).toBe(2);

    state.online = true;
    const again = open();
    expect(again.entries().map((item) => item.id)).toEqual(["a", "b"]);
    await Promise.all([again.flush(), again.flush()]);
    expect(state.got).toEqual([
      { path: "/api/a", body: { id: "a", checked: true } },
      { path: "/api/b", body: { id: "b" } },
    ]);
    expect(again.entries()).toEqual([]);
    expect(kept.size).toBe(0);
  });

  it("lets nothing overtake what was made before it", async () => {
    const { state, open } = world();
    const outbox = open();
    state.online = false;
    await outbox.deliver(entry("a"));
    state.online = true;
    await outbox.deliver(entry("b"));
    expect(state.got.map((item) => item.path)).toEqual(["/api/a", "/api/b"]);
  });

  it("keeps a refused entry with its reason, goes on with the rest, and forgets it when it is taken away", async () => {
    const { state, open } = world();
    const outbox = open();
    state.online = false;
    await outbox.deliver(entry("a"));
    await outbox.deliver(entry("b"));
    state.online = true;
    state.refuse["/api/a"] = "locked";
    await outbox.flush();
    expect(outbox.entries().map((item) => [item.id, item.refused])).toEqual([["a", "locked"]]);
    expect(outbox.waiting()).toBe(0);
    outbox.drop("a");
    expect(outbox.entries()).toEqual([]);
  });

  it("shows a refusal of the server to the form instead of keeping it", async () => {
    const { state, open } = world();
    state.refuse["/api/a"] = "check";
    const outbox = open();
    await expect(outbox.deliver(entry("a"))).rejects.toMatchObject({ code: "check" });
    expect(outbox.entries()).toEqual([]);
  });

  it("waits for another time when nobody is signed in", async () => {
    const { state, open } = world();
    const outbox = open();
    state.online = false;
    await outbox.deliver(entry("a"));
    state.online = true;
    state.refuse["/api/a"] = "unauthorized";
    await outbox.flush();
    expect(outbox.waiting()).toBe(1);
  });

  it("survives a store that holds rubbish", () => {
    const outbox = new Outbox("k", { getItem: () => '[1,{"id":5}]', setItem: () => {}, removeItem: () => {} });
    expect(outbox.entries()).toEqual([]);
  });
});
