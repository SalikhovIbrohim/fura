import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "./accounts.js";

/** Who holds a cash desk (docs/spec.md, section 17; desks.ts): the guards the routes of money share. */

export const KEEPERS: readonly Role[] = ["admin", "owner"];

type Queryable = pg.Pool | pg.PoolClient;
export type Desk = { id: number; name: string };

/** The desk of an office member: his own, in use. None for anybody else, and none before the desks were there. */
export async function deskOf(db: Queryable, auth: { company: { id: string }; user: { id: string | number }; role: Role } | null | undefined): Promise<Desk | null> {
  if (!auth || auth.role !== "office") return null;
  try {
    const found = await db.query<{ id: string; name: string }>("SELECT id, name FROM cash_desks WHERE company_id = $1 AND user_id = $2 AND is_active", [auth.company.id, auth.user.id]);
    return found.rows[0] ? { id: Number(found.rows[0].id), name: found.rows[0].name } : null;
  } catch (error) {
    // A database that has no desks yet (it is being updated): nobody has one.
    if ((error as { code?: string }).code === "42P01") return null;
    throw error;
  }
}

/**
 * The guard of a route the owner and the admin use and an office member with a desk uses too (he records through his
 * desk): 403 for everybody else.
 */
export function deskHolders(app: FastifyInstance, pool: pg.Pool, roles: readonly Role[] = KEEPERS) {
  const requireHolder = async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.auth && roles.includes(request.auth.role)) return;
    if (!(await deskOf(pool, request.auth))) return reply.code(403).send({ error: "forbidden" });
  };
  return { onRequest: [app.authenticate, requireHolder] };
}
