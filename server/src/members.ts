import type { FastifyInstance, FastifyReply } from "fastify";
import type pg from "pg";
import {
  AccountError,
  NAME_MAX_LENGTH,
  ROLES,
  addMember,
  listMembers,
  lockCompanyMembers,
  updateMember,
  type Role,
} from "./accounts.js";
import type { AuthContext } from "./auth.js";
import { withTransaction } from "./db.js";
import { parseTelegramId } from "./telegram-auth.js";

const name = { type: "string", minLength: 1, maxLength: NAME_MAX_LENGTH } as const;
const role = { type: "string", enum: ROLES } as const;

const ADD_BODY = {
  type: "object",
  required: ["telegramId", "name", "role"],
  additionalProperties: false,
  properties: {
    telegramId: { anyOf: [{ type: "integer" }, { type: "string", maxLength: 32 }] },
    name,
    role,
  },
} as const;

const EDIT_BODY = {
  type: "object",
  minProperties: 1,
  additionalProperties: false,
  properties: { name, role, isActive: { type: "boolean" } },
} as const;

const USER_PARAMS = {
  type: "object",
  required: ["userId"],
  properties: { userId: { type: "string", pattern: "^[1-9][0-9]{0,15}$" } },
} as const;

/** A trimmed name that can be kept: not blank, and without the NUL character, which PostgreSQL keeps in no text. */
const isStorableName = (value: string): boolean => value !== "" && !value.includes("\u0000");

/** The members of the signed-in admin's company. Every query here is bound to that company and to no other. */
export async function registerMembers(app: FastifyInstance, options: { pool: pg.Pool; now: () => Date }) {
  const { pool, now } = options;
  const adminOnly = { onRequest: [app.authenticate, app.requireAdmin] };

  /**
   * A change to the members, as the admin `auth`: in one transaction, under the company's lock, and only if the
   * admin is still one once the lock is held (a change that waited for another may have been overtaken by it).
   */
  const asAdmin = async <Result>(auth: AuthContext, reply: FastifyReply, work: (client: pg.PoolClient) => Promise<Result>) => {
    try {
      return await withTransaction(pool, auth.user.id, async (client) => {
        await lockCompanyMembers(client, auth.company.id);
        const still = await client.query(
          "SELECT 1 FROM memberships WHERE company_id = $1 AND user_id = $2 AND role = 'admin' AND is_active",
          [auth.company.id, auth.user.id],
        );
        if (still.rowCount !== 1) throw new Forbidden();
        return await work(client);
      });
    } catch (error) {
      if (error instanceof Forbidden) return reply.code(403).send({ error: "forbidden" });
      if (error instanceof AccountError) {
        // A member of another company is, from here, no member at all.
        if (error.code === "member_not_found") return reply.code(404).send({ error: "not_found" });
        if (error.code === "already_member" || error.code === "last_admin" || error.code === "driver_card_linked") {
          return reply.code(409).send({ error: error.code });
        }
      }
      throw error;
    }
  };

  app.get("/api/members", adminOnly, async (request) => ({
    members: await listMembers(pool, request.auth!.company.id),
  }));

  app.post<{ Body: { telegramId: unknown; name: string; role: Role } }>(
    "/api/members",
    { ...adminOnly, schema: { body: ADD_BODY } },
    async (request, reply) => {
      const auth = request.auth!;
      const telegramId = parseTelegramId(request.body.telegramId);
      const memberName = request.body.name.trim();
      if (telegramId === null || !isStorableName(memberName)) return reply.code(400).send({ error: "bad_request" });

      const member = await asAdmin(auth, reply, (client) =>
        addMember(client, { companyId: auth.company.id, telegramId, name: memberName, role: request.body.role, createdBy: auth.user.id }),
      );
      if (reply.sent) return reply;
      return reply.code(201).send({ member });
    },
  );

  app.patch<{ Params: { userId: string }; Body: { name?: string; role?: Role; isActive?: boolean } }>(
    "/api/members/:userId",
    { ...adminOnly, schema: { body: EDIT_BODY, params: USER_PARAMS } },
    async (request, reply) => {
      const auth = request.auth!;
      const memberName = request.body.name?.trim();
      if (memberName !== undefined && !isStorableName(memberName)) return reply.code(400).send({ error: "bad_request" });

      const member = await asAdmin(auth, reply, (client) =>
        updateMember(client, {
          companyId: auth.company.id,
          userId: request.params.userId,
          name: memberName,
          role: request.body.role,
          isActive: request.body.isActive,
          actor: auth.user.id,
          at: now(),
        }),
      );
      if (reply.sent) return reply;
      return { member };
    },
  );
}

class Forbidden extends Error {}
