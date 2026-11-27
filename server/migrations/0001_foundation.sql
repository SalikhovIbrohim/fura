-- Foundation: people, companies, access, currencies and the change history.
-- See docs/data-model.md, sections 1, 3.1, 3.3, 5.1, 5.2 and 5.6.
--
-- Rules of section 1 that already show here:
--   * every table except the global `users` and `currencies` carries company_id (`companies` is the company itself);
--   * people are referenced through their membership, by the pair (company_id, user_id), never through `users`;
--   * created_by is nullable and NULL means "the system" (the admin command line, the bootstrap of a company);
--   * enumerations are text with a CHECK.
-- No table of this migration is a parent with a surrogate id inside a company, so none needs UNIQUE (company_id, id):
-- `memberships` and `company_currencies` are referenced by their composite primary keys.
-- A composite foreign key whose company_id is NOT NULL is checked whenever the other column is filled, so the
-- optional "who" columns below need no separate single-column key (rule 11).

-- Identity only: the Telegram account and the person's own language. What a company calls the person is
-- `memberships.name`, so no company can read or change what another one stored.
CREATE TABLE users (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The Telegram account. 64 bits: the server reads it as text, never as a JavaScript number.
  telegram_id bigint NOT NULL UNIQUE CHECK (telegram_id > 0),
  lang        text NOT NULL DEFAULT 'ru' CHECK (lang IN ('ru', 'uz')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE companies (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name       text NOT NULL CHECK (btrim(name) <> ''),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- No foreign key: a company exists before its first membership.
  created_by bigint
);

CREATE TABLE memberships (
  company_id bigint NOT NULL REFERENCES companies (id),
  user_id    bigint NOT NULL REFERENCES users (id),
  -- The person's name as this company shows it. Each company keeps its own.
  name       text NOT NULL CHECK (btrim(name) <> ''),
  role       text NOT NULL CHECK (role IN ('admin', 'owner', 'driver', 'office')),
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by bigint,
  PRIMARY KEY (company_id, user_id),
  FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id)
);

CREATE INDEX memberships_user_id_idx ON memberships (user_id);

-- 1:1 with companies: the primary key is the foreign key. Created in one transaction with the company.
CREATE TABLE company_settings (
  company_id        bigint PRIMARY KEY REFERENCES companies (id),
  app_name          text NOT NULL CHECK (btrim(app_name) <> ''),
  payment_due_days  integer NOT NULL DEFAULT 30 CHECK (payment_due_days >= 0),
  -- The day through which months are closed; NULL while nothing is closed.
  closed_through    date,
  telegram_group_id bigint,
  google_sheet_id   text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        bigint,
  FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id)
);

-- A signed-in browser or Mini App. Only a SHA-256 hash of the cookie token is stored.
CREATE TABLE sessions (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash   text NOT NULL UNIQUE,
  company_id   bigint NOT NULL,
  user_id      bigint NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  FOREIGN KEY (company_id, user_id) REFERENCES memberships (company_id, user_id)
);

CREATE INDEX sessions_member_idx ON sessions (company_id, user_id);
CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);

CREATE TABLE currencies (
  code           text PRIMARY KEY CHECK (code ~ '^[A-Z]{3}$'),
  -- Digits after the decimal point: amounts are stored as whole minor units.
  minor_exponent smallint NOT NULL CHECK (minor_exponent BETWEEN 0 AND 4),
  name_ru        text NOT NULL CHECK (btrim(name_ru) <> ''),
  name_uz        text NOT NULL CHECK (btrim(name_uz) <> ''),
  created_at     timestamptz NOT NULL DEFAULT now()
);

INSERT INTO currencies (code, minor_exponent, name_ru, name_uz) VALUES
  ('USD', 2, 'Доллар США',          'AQSh dollari'),
  ('UZS', 2, 'Узбекский сум',       'Oʻzbek soʻmi'),
  ('RUB', 2, 'Российский рубль',    'Rossiya rubli'),
  ('KZT', 2, 'Казахстанский тенге', 'Qozogʻiston tengesi'),
  ('KGS', 2, 'Киргизский сом',      'Qirgʻiz somi'),
  ('CNY', 2, 'Китайский юань',      'Xitoy yuani'),
  ('BYN', 2, 'Белорусский рубль',   'Belarus rubli');

-- Which currencies a company works with. Every later money column references this pair.
CREATE TABLE company_currencies (
  company_id    bigint NOT NULL REFERENCES companies (id),
  currency_code text NOT NULL REFERENCES currencies (code),
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    bigint,
  PRIMARY KEY (company_id, currency_code),
  FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id)
);

CREATE TABLE audit_log (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id bigint NOT NULL REFERENCES companies (id),
  table_name text NOT NULL,
  row_id     text NOT NULL,
  -- Who made the change; NULL is the system.
  user_id    bigint,
  at         timestamptz NOT NULL DEFAULT now(),
  -- The row before and after: NULL before on insert, NULL after on delete.
  before     jsonb,
  after      jsonb,
  FOREIGN KEY (company_id, user_id) REFERENCES memberships (company_id, user_id)
);

CREATE INDEX audit_log_row_idx ON audit_log (company_id, table_name, row_id, id);

-- The one trigger function that writes audit_log, for any table.
--
-- The trigger arguments name the columns that identify the row inside its company; their values, joined by ':',
-- become row_id. The acting user is the transaction-local setting safar.user_id (see withTransaction in
-- server/src/db.ts); unset or empty means the system and is stored as NULL.
--
-- A table without company_id is global (`users`): its change is written only into the company it was made from,
-- the transaction-local setting safar.company_id (see PATCH /api/me in server/src/auth.ts). Without that setting
-- nothing is written: what a person does in one company is never history of another.
CREATE FUNCTION audit_row() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  old_row jsonb;
  new_row jsonb;
  any_row jsonb;
  actor   bigint := NULLIF(current_setting('safar.user_id', true), '')::bigint;
  company bigint := NULLIF(current_setting('safar.company_id', true), '')::bigint;
  key     text;
BEGIN
  IF TG_OP <> 'INSERT' THEN old_row := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN new_row := to_jsonb(NEW); END IF;
  -- An update that changed nothing is not history.
  IF TG_OP = 'UPDATE' AND old_row = new_row THEN RETURN NULL; END IF;
  any_row := COALESCE(new_row, old_row);

  SELECT string_agg(any_row ->> arg.name, ':' ORDER BY arg.position)
    INTO key
    FROM unnest(TG_ARGV) WITH ORDINALITY AS arg (name, position);
  IF key IS NULL THEN
    RAISE EXCEPTION 'audit_row on %: the trigger must name the key columns of the row', TG_TABLE_NAME;
  END IF;

  IF any_row ? 'company_id' THEN
    INSERT INTO audit_log (company_id, table_name, row_id, user_id, before, after)
    VALUES ((any_row ->> 'company_id')::bigint, TG_TABLE_NAME, key, actor, old_row, new_row);
  ELSIF company IS NOT NULL THEN
    INSERT INTO audit_log (company_id, table_name, row_id, user_id, before, after)
    VALUES (company, TG_TABLE_NAME, key, actor, old_row, new_row);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER memberships_audit
  AFTER INSERT OR UPDATE OR DELETE ON memberships
  FOR EACH ROW EXECUTE FUNCTION audit_row('user_id');

CREATE TRIGGER company_settings_audit
  AFTER INSERT OR UPDATE OR DELETE ON company_settings
  FOR EACH ROW EXECUTE FUNCTION audit_row('company_id');

CREATE TRIGGER company_currencies_audit
  AFTER INSERT OR UPDATE OR DELETE ON company_currencies
  FOR EACH ROW EXECUTE FUNCTION audit_row('currency_code');

-- A person's language, in the history of the company they changed it from. A new user has no membership yet:
-- the membership insert that follows is what the history shows.
CREATE TRIGGER users_audit
  AFTER UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');
