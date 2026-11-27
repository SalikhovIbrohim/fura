import type { FastifyInstance } from "fastify";
import type pg from "pg";

type CurrencyRow = { code: string; minor_exponent: number; name_ru: string; name_uz: string; is_active: boolean };

/** The currencies of the signed-in member's company, the dollar first: it is the currency everything is valued in. */
export async function registerCurrencies(app: FastifyInstance, options: { pool: pg.Pool }) {
  app.get("/api/currencies", { onRequest: app.authenticate }, async (request) => {
    const result = await options.pool.query<CurrencyRow>(
      `SELECT c.code, c.minor_exponent, c.name_ru, c.name_uz, cc.is_active
         FROM company_currencies cc JOIN currencies c ON c.code = cc.currency_code
        WHERE cc.company_id = $1
        ORDER BY (c.code = 'USD') DESC, c.code`,
      [request.auth!.company.id],
    );
    return {
      currencies: result.rows.map((row) => ({
        code: row.code,
        minorExponent: row.minor_exponent,
        nameRu: row.name_ru,
        nameUz: row.name_uz,
        isActive: row.is_active,
      })),
    };
  });
}
