// What a database is made of, as text that can be compared: the tables and their columns, the constraints, the
// indexes, the triggers, the functions, the views, the sequences and the types of the schema public. A restored copy
// must have exactly what the migrations make (deploy/lib/restore.mjs): a copy that lost a trigger of the journal
// would still open and still show numbers.
//
// `db` is anything with the `query` of the pg module (a client or a pool).

const QUERIES = {
  table: `
    SELECT c.relname AS name,
           c.relkind::text || ' ' || c.relpersistence::text || CASE WHEN c.relrowsecurity THEN ' row security' ELSE '' END AS definition
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')`,
  column: `
    SELECT c.relname || '.' || a.attname AS name,
           (row_number() OVER (PARTITION BY c.oid ORDER BY a.attnum))::text || ' ' || format_type(a.atttypid, a.atttypmod)
             || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
             || CASE WHEN a.attidentity <> '' THEN ' IDENTITY ' || a.attidentity::text ELSE '' END
             || CASE WHEN a.attgenerated <> '' THEN ' GENERATED ' || a.attgenerated::text ELSE '' END
             || COALESCE(' DEFAULT ' || pg_get_expr(d.adbin, d.adrelid), '') AS definition
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v') AND a.attnum > 0 AND NOT a.attisdropped`,
  constraint: `
    SELECT COALESCE(c.relname, t.typname) || '.' || k.conname AS name,
           k.contype::text || ' ' || pg_get_constraintdef(k.oid) AS definition
      FROM pg_constraint k
      LEFT JOIN pg_class c ON c.oid = k.conrelid
      LEFT JOIN pg_type t ON t.oid = k.contypid
     WHERE k.connamespace = 'public'::regnamespace`,
  index: `
    SELECT i.relname AS name,
           pg_get_indexdef(x.indexrelid)
             || CASE WHEN x.indisprimary THEN ' [primary]' ELSE '' END
             || CASE WHEN NOT x.indisvalid THEN ' [INVALID]' ELSE '' END
             || CASE WHEN NOT x.indisready THEN ' [NOT READY]' ELSE '' END AS definition
      FROM pg_index x
      JOIN pg_class i ON i.oid = x.indexrelid
     WHERE i.relnamespace = 'public'::regnamespace`,
  trigger: `
    SELECT c.relname || '.' || t.tgname AS name,
           pg_get_triggerdef(t.oid) || ' [enabled ' || t.tgenabled::text || ']' AS definition
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
     WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal`,
  function: `
    SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS name,
           CASE WHEN p.prokind IN ('f', 'p') THEN pg_get_functiondef(p.oid) ELSE p.prokind::text || ' ' || pg_get_function_result(p.oid) END AS definition
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')`,
  view: `
    SELECT c.relname AS name, c.relkind::text || ' ' || pg_get_viewdef(c.oid) AS definition
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('v', 'm')`,
  sequence: `
    SELECT c.relname AS name,
           format_type(s.seqtypid, NULL) || ' start ' || s.seqstart || ' by ' || s.seqincrement || ' min ' || s.seqmin || ' max ' || s.seqmax
             || CASE WHEN s.seqcycle THEN ' cycle' ELSE '' END AS definition
      FROM pg_sequence s
      JOIN pg_class c ON c.oid = s.seqrelid
     WHERE c.relnamespace = 'public'::regnamespace`,
  type: `
    SELECT t.typname AS name,
           t.typtype::text || ' ' || COALESCE(format_type(NULLIF(t.typbasetype, 0), t.typtypmod), '')
             || COALESCE((SELECT ' ' || string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid), '')
             || CASE WHEN t.typnotnull THEN ' NOT NULL' ELSE '' END AS definition
      FROM pg_type t
     WHERE t.typnamespace = 'public'::regnamespace AND t.typtype IN ('e', 'd', 'r')`,
  policy: `
    SELECT c.relname || '.' || p.polname AS name,
           p.polcmd::text || ' ' || COALESCE(pg_get_expr(p.polqual, p.polrelid), '') || ' / ' || COALESCE(pg_get_expr(p.polwithcheck, p.polrelid), '') AS definition
      FROM pg_policy p
      JOIN pg_class c ON c.oid = p.polrelid
     WHERE c.relnamespace = 'public'::regnamespace`,
  extension: `SELECT e.extname AS name, 'extension' AS definition FROM pg_extension e WHERE e.extname <> 'plpgsql'`,
};

/** The kinds of things a snapshot holds, in the order they are reported. */
export const KINDS = Object.keys(QUERIES);

/** Everything the schema public is made of: a Map from "<kind> <name>" to its definition as PostgreSQL writes it. */
export async function snapshotCatalog(db) {
  const snapshot = new Map();
  for (const [kind, sql] of Object.entries(QUERIES)) {
    for (const row of (await db.query(sql)).rows) snapshot.set(`${kind} ${row.name}`, String(row.definition));
  }
  return snapshot;
}

/**
 * Compares what a database has (`actual`) with what it should have (`expected`).
 *
 *   missing     in `expected` and not in `actual`: something the migrations make is not there
 *   different   in both, defined differently
 *   unexpected  in `actual` only: something made by hand; reported, and not by itself a fault
 *
 * `same` is true when nothing is missing and nothing is different.
 */
export function compareCatalogs(expected, actual) {
  const missing = [];
  const different = [];
  const unexpected = [];
  for (const [key, definition] of expected) {
    if (!actual.has(key)) missing.push(key);
    else if (actual.get(key) !== definition) different.push({ key, expected: definition, actual: actual.get(key) });
  }
  for (const key of actual.keys()) if (!expected.has(key)) unexpected.push(key);
  return { same: missing.length === 0 && different.length === 0, missing: missing.sort(), different, unexpected: unexpected.sort() };
}

/** How many of each kind a snapshot holds, and the ones a person asks about by name: triggers, unique indexes, constraints. */
export function countCatalog(snapshot) {
  const counts = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
  let uniqueIndexes = 0;
  for (const [key, definition] of snapshot) {
    const kind = key.slice(0, key.indexOf(" "));
    counts[kind]++;
    if (kind === "index" && /^CREATE UNIQUE INDEX /.test(definition)) uniqueIndexes++;
  }
  return { ...counts, uniqueIndexes };
}
