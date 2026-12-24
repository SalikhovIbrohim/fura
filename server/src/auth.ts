import { createHash, randomBytes } from "node:crypto";
import fastifyCookie from "@fastify/cookie";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { LANGS, ROLES, lockCompanyMembers, switchRole, type Lang, type Role } from "./accounts.js";
import { withTransaction } from "./db.js";
import { acceptInvite, isCardless, findInviteByCode, inviteStatus, lockInvite, type InviteRow } from "./invites.js";
import { checkInitData, checkWidgetData, parseTelegramId, type TelegramCheck } from "./telegram-auth.js";

export const SESSION_COOKIE = "safar_session";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A session in use is extended at most this often: not a write on every request. */
const EXTEND_AFTER_MS = 60 * 60 * 1000;

/** Who is asking: the signed-in person, the company they are in and their role there. Read afresh on every request. */
export type AuthContext = {
  sessionId: string;
  user: { id: string; name: string; lang: Lang };
  company: { id: string; name: string; appName: string };
  role: Role;
  /** Whether they may move themselves to another role (`switchRole` in accounts.ts). */
  canSwitchRole: boolean;
};

declare module "fastify" {
  interface FastifyInstance {
    /** onRequest hook: 401 unless the request carries a live session of an active member. Fills `request.auth`. */
    authenticate(request: FastifyRequest, reply: FastifyReply): Promise<void>;
    /** onRequest hook, after `authenticate`: 403 unless the member is an admin. */
    requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<void>;
  }
  interface FastifyRequest {
    auth: AuthContext | null;
  }
}

export type AuthOptions = {
  pool: pg.Pool;
  now: () => Date;
  sessionDays: number;
  /**
   * A real server (NODE_ENV=production). The session cookie is then `SameSite=None; Secure; Partitioned`: inside
   * Telegram for the web the Mini App runs in a cross-site iframe, where a Lax cookie is neither stored nor sent.
   * Otherwise (plain-HTTP development, tests) it is `SameSite=Lax`.
   */
  production: boolean;
  /** The token of the Telegram bot; without it the Telegram sign-in routes answer 503. */
  telegramBotToken: string | undefined;
  /** Registers POST /api/auth/dev. The caller has already made sure this is a development or test run. */
  devLogin: boolean;
};

/** The body of GET /api/me, also the answer to every sign-in. */
export function meBody(auth: AuthContext) {
  return {
    user: { id: Number(auth.user.id), name: auth.user.name, lang: auth.user.lang },
    company: { id: Number(auth.company.id), name: auth.company.name, appName: auth.company.appName },
    role: auth.role,
    canSwitchRole: auth.canSwitchRole,
  };
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Why a sign-in ends without a session. */
type SignInRefusal = "no_access" | "invite_invalid" | "invite_expired" | "invite_revoked" | "invite_used";

type SessionRow = {
  session_id: string;
  last_seen_at: Date;
  user_id: string;
  user_name: string;
  lang: Lang;
  company_id: string;
  company_name: string;
  app_name: string;
  role: Role;
  may_switch_role: boolean;
};

/** The code of an invite link, when the person came by one. Whether it is any good is the sign-in's to say. */
const invite = { type: "string", maxLength: 128 } as const;

const INIT_DATA_BODY = {
  type: "object",
  required: ["initData"],
  additionalProperties: false,
  properties: { initData: { type: "string", minLength: 1, maxLength: 8192 }, invite },
} as const;

const scalar = { anyOf: [{ type: "string", maxLength: 2048 }, { type: "number" }, { type: "boolean" }] } as const;
// Telegram may add fields; whatever it sent is part of what it signed, so unknown scalars pass through.
const WIDGET_BODY = {
  type: "object",
  required: ["id", "auth_date", "hash"],
  maxProperties: 21,
  additionalProperties: scalar,
  properties: {
    // Ours, not Telegram's: taken out before the signature is checked.
    invite,
    id: { anyOf: [{ type: "integer" }, { type: "string", maxLength: 32 }] },
    auth_date: { anyOf: [{ type: "integer" }, { type: "string", maxLength: 16 }] },
    hash: { type: "string", maxLength: 128 },
  },
} as const;

const DEV_BODY = {
  type: "object",
  required: ["telegramId"],
  additionalProperties: false,
  properties: { telegramId: { anyOf: [{ type: "integer" }, { type: "string", maxLength: 32 }] }, invite },
} as const;

const LANG_BODY = {
  type: "object",
  required: ["lang"],
  additionalProperties: false,
  properties: { lang: { type: "string", enum: LANGS } },
} as const;

const ROLE_BODY = {
  type: "object",
  required: ["role"],
  additionalProperties: false,
  properties: { role: { type: "string", enum: ROLES } },
} as const;

export async function registerAuth(app: FastifyInstance, options: AuthOptions) {
  const { pool, now, sessionDays, telegramBotToken } = options;
  const lifetimeMs = sessionDays * DAY_MS;

  await app.register(fastifyCookie);
  app.decorateRequest("auth", null);

  // SameSite=None gives up the protection against cross-site requests that Lax gave: the Origin check on every
  // state-changing route (see buildApp) is what stands in for it.
  const cookieAttributes = options.production
    ? ({ path: "/", httpOnly: true, sameSite: "none", secure: true, partitioned: true } as const)
    : ({ path: "/", httpOnly: true, sameSite: "lax", secure: false } as const);
  const setCookie = (reply: FastifyReply, token: string) => {
    reply.setCookie(SESSION_COOKIE, token, { ...cookieAttributes, maxAge: sessionDays * 24 * 60 * 60 });
  };
  const clearCookie = (reply: FastifyReply) => {
    reply.clearCookie(SESSION_COOKIE, cookieAttributes);
  };

  /** The session behind a cookie token: live, and of a membership that is still active. */
  const loadSession = async (token: string): Promise<(AuthContext & { lastSeenAt: Date }) | null> => {
    const result = await pool.query<SessionRow>(
      `SELECT s.id AS session_id, s.last_seen_at, u.id AS user_id, m.name AS user_name, u.lang,
              c.id AS company_id, c.name AS company_name, cs.app_name, m.role,
              COALESCE((to_jsonb(m) ->> 'may_switch_role')::boolean, false) AS may_switch_role
         FROM sessions s
         JOIN memberships m ON m.company_id = s.company_id AND m.user_id = s.user_id
         JOIN users u ON u.id = s.user_id
         JOIN companies c ON c.id = s.company_id
         JOIN company_settings cs ON cs.company_id = s.company_id
        WHERE s.token_hash = $1 AND s.expires_at > $2 AND m.is_active`,
      [hashToken(token), now()],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      sessionId: row.session_id,
      lastSeenAt: row.last_seen_at,
      user: { id: row.user_id, name: row.user_name, lang: row.lang },
      company: { id: row.company_id, name: row.company_name, appName: row.app_name },
      role: row.role,
      canSwitchRole: row.role === "admin" || row.may_switch_role,
    };
  };

  app.decorate("authenticate", async (request: FastifyRequest, reply: FastifyReply) => {
    const token = request.cookies[SESSION_COOKIE];
    const session = token ? await loadSession(token) : null;
    if (!token || !session) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    const { lastSeenAt, ...auth } = session;
    request.auth = auth;

    // A session lives SESSION_DAYS from its last use.
    const at = now();
    if (at.getTime() - lastSeenAt.getTime() >= EXTEND_AFTER_MS) {
      await pool.query("UPDATE sessions SET last_seen_at = $2, expires_at = $3 WHERE id = $1", [
        auth.sessionId,
        at,
        new Date(at.getTime() + lifetimeMs),
      ]);
      setCookie(reply, token);
    }
  });

  app.decorate("requireAdmin", async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.auth?.role !== "admin") {
      return reply.code(403).send({ error: "forbidden" });
    }
  });

  /**
   * Starts a session for a Telegram account that Telegram (or the development switch) has vouched for.
   * The account needs an active membership. With several, the person stays in the company this browser is already
   * signed in to (a live session cookie of the same person, whose membership there is still active); otherwise the
   * company with the lowest id is the one. So being added to another company never moves a person out of their own.
   *
   * With the code of an invite link, a pending invite makes the account a member of the invite's company first, and
   * the session is opened there. An invite into a company where the person is an active member already is left
   * alone, whatever its state. An invite that cannot be used (unknown, run out, revoked, used by somebody else) is
   * an answer of its own only for a person with no way in: one who has a membership is signed in as without it.
   */
  const signIn = async (request: FastifyRequest, reply: FastifyReply, telegramId: string, inviteCode?: string) => {
    const token = randomBytes(32).toString("base64url");
    const started = now();
    const previous = request.cookies[SESSION_COOKIE];
    const previousHash = previous ? hashToken(previous) : "";

    const outcome = await withTransaction(pool, null, async (client): Promise<"in" | SignInRefusal> => {
      // The lock makes taking access away wait for this transaction: it then finds the new session and deletes it.
      // One that got there first has already made the membership inactive, and it is not among these rows.
      const activeMemberships = async () =>
        (
          await client.query<{ company_id: string; user_id: string }>(
            `SELECT m.company_id, m.user_id
               FROM users u JOIN memberships m ON m.user_id = u.id
              WHERE u.telegram_id = $1 AND m.is_active
              ORDER BY m.company_id
                FOR SHARE OF m`,
            [telegramId],
          )
        ).rows;
      let active = await activeMemberships();

      let invite: InviteRow | null | undefined = inviteCode === undefined ? undefined : await findInviteByCode(client, inviteCode);
      // One who is in the company already comes in as always and leaves the link alone, unless it gives a driver without a card his card.
      const givesCard = async () => {
        const here = invite?.driver_id != null ? active.find((row) => row.company_id === invite!.company_id) : undefined;
        return here !== undefined && isCardless(client, here.company_id, here.user_id);
      };
      let gives = await givesCard();
      const usable = () =>
        invite != null && inviteStatus(invite, started) === "pending" && (gives || !active.some((row) => row.company_id === invite!.company_id));
      let joined: { company_id: string; user_id: string } | undefined;
      if (invite && usable()) {
        // What was read so far is a first look. Under the company's lock (no change to its members runs beside
        // this one) and the invite's own, both are read again: of two people with one link, the second to get here
        // finds the invite used.
        await lockCompanyMembers(client, invite.company_id);
        invite = await lockInvite(client, invite.company_id, invite.id);
        active = await activeMemberships();
        gives = await givesCard();
        if (invite && usable()) joined = await acceptInvite(client, invite, telegramId, started);
      }

      if (!joined && active.length === 0) {
        if (inviteCode === undefined) return "no_access";
        if (!invite) return "invite_invalid";
        const status = inviteStatus(invite, started);
        if (status === "expired") return "invite_expired";
        if (status === "revoked") return "invite_revoked";
        if (status === "used") {
          // Their own invite, opened again after access was taken away: the answer is about the access.
          const user = await client.query("SELECT 1 FROM users WHERE telegram_id = $1 AND id = $2", [telegramId, invite.used_by]);
          return user.rowCount === 1 ? "no_access" : "invite_used";
        }
        return "no_access";
      }

      const current = previous
        ? (
            await client.query<{ company_id: string; user_id: string }>(
              "SELECT company_id, user_id FROM sessions WHERE token_hash = $1 AND expires_at > $2",
              [previousHash, started],
            )
          ).rows[0]
        : undefined;
      const membership =
        joined ?? active.find((row) => row.company_id === current?.company_id && row.user_id === current.user_id) ?? active[0]!;

      // The session this browser had is replaced, and what has run out is swept, so the table does not grow
      // with every opening of the Mini App.
      await client.query("DELETE FROM sessions WHERE expires_at <= $1 OR token_hash = $2", [started, previousHash]);
      await client.query(
        `INSERT INTO sessions (token_hash, company_id, user_id, created_at, last_seen_at, expires_at)
         VALUES ($1, $2, $3, $4, $4, $5)`,
        [hashToken(token), membership.company_id, membership.user_id, started, new Date(started.getTime() + lifetimeMs)],
      );
      return "in";
    });
    if (outcome !== "in") return reply.code(403).send({ error: outcome });

    // Access taken away right after the commit: the session is gone with it.
    const session = await loadSession(token);
    if (!session) return reply.code(403).send({ error: "no_access" });

    setCookie(reply, token);
    return reply.code(200).send(meBody(session));
  };

  const answerTelegram = (request: FastifyRequest, reply: FastifyReply, checked: TelegramCheck, inviteCode?: string) => {
    if (!checked.ok) return reply.code(401).send({ error: checked.reason });
    return signIn(request, reply, checked.telegramId, inviteCode);
  };

  // Before the body is looked at: without a bot there is nothing to check a signature against.
  const requireBot = async (_request: FastifyRequest, reply: FastifyReply) => {
    if (!telegramBotToken) return reply.code(503).send({ error: "telegram_not_configured" });
  };

  app.post<{ Body: { initData: string; invite?: string } }>(
    "/api/auth/telegram",
    { onRequest: requireBot, schema: { body: INIT_DATA_BODY } },
    (request, reply) =>
      answerTelegram(request, reply, checkInitData(request.body.initData, telegramBotToken!, now().getTime()), request.body.invite),
  );

  app.post<{ Body: Record<string, unknown> & { invite?: string } }>(
    "/api/auth/telegram-widget",
    { onRequest: requireBot, schema: { body: WIDGET_BODY } },
    (request, reply) => {
      // Telegram signed its own fields only.
      const { invite: inviteCode, ...signed } = request.body;
      return answerTelegram(request, reply, checkWidgetData(signed, telegramBotToken!, now().getTime()), inviteCode);
    },
  );

  if (options.devLogin) {
    app.post<{ Body: { telegramId: unknown; invite?: string } }>("/api/auth/dev", { schema: { body: DEV_BODY } }, async (request, reply) => {
      const telegramId = parseTelegramId(request.body.telegramId);
      if (telegramId === null) return reply.code(400).send({ error: "bad_request" });
      return signIn(request, reply, telegramId, request.body.invite);
    });
  }

  app.post("/api/auth/logout", async (request, reply) => {
    const token = request.cookies[SESSION_COOKIE];
    if (token) {
      await pool.query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(token)]);
    }
    clearCookie(reply);
    return reply.code(204).send();
  });

  app.get("/api/me", { onRequest: app.authenticate }, async (request) => meBody(request.auth!));

  app.patch<{ Body: { lang: Lang } }>(
    "/api/me",
    { onRequest: app.authenticate, schema: { body: LANG_BODY } },
    async (request) => {
      const auth = request.auth!;
      await withTransaction(pool, auth.user.id, async (client) => {
        // `users` is global: the history of this change belongs to the company it was made from, and to no other.
        await client.query("SELECT set_config('safar.company_id', $1, true)", [auth.company.id]);
        await client.query("UPDATE users SET lang = $2 WHERE id = $1", [auth.user.id, request.body.lang]);
      });
      return meBody({ ...auth, user: { ...auth.user, lang: request.body.lang } });
    },
  );

  /** An admin tries another role, and comes back: see `switchRole`. Everybody else gets 403. */
  app.post<{ Body: { role: Role } }>("/api/me/role", { onRequest: app.authenticate, schema: { body: ROLE_BODY } }, async (request, reply) => {
    const auth = request.auth!;
    const done = await withTransaction(pool, auth.user.id, (client) => switchRole(client, { companyId: auth.company.id, userId: auth.user.id, role: request.body.role }));
    if (!done) return reply.code(403).send({ error: "forbidden" });
    return meBody({ ...auth, role: request.body.role, canSwitchRole: true });
  });
}
