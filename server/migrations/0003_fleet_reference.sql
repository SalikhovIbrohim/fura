-- Reference lists of the fleet and its people: trucks, drivers, clients, cities.
-- See docs/data-model.md, sections 1, 3.4, 4, 5.1 (drivers) and 5.2.
--
-- Each table is a parent with a surrogate id inside a company, so each has UNIQUE (company_id, id) for the composite
-- foreign keys of the tables to come (rule 2 of section 1). Nothing is deleted: a row that is not used any more is
-- switched off with is_active. created_by goes through `memberships`; NULL is the system.
--
-- There is no driver column on `trucks` and no truck column on `drivers`: which driver drives which truck is said by
-- a trip (section 3.4), a later migration.

CREATE TABLE trucks (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id         bigint NOT NULL REFERENCES companies (id),
  -- The registration plate, as the admin typed it.
  plate              text NOT NULL CHECK (btrim(plate) <> ''),
  trailer_type       text NOT NULL CHECK (trailer_type IN ('tent', 'ref')),
  is_active          boolean NOT NULL DEFAULT true,
  -- The topic of the truck in the company's Telegram group; filled by the mirror, a later ticket.
  telegram_thread_id bigint,
  onec_code          text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  created_by         bigint,
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id)
);

-- One plate, one truck in a company: "01 a 123 bc" and " 01 A 123 BC " are the same plate. Compared without regard
-- to the case of the letters and to whatever blank characters stand around (spaces, tabs, line ends).
CREATE UNIQUE INDEX trucks_plate_key ON trucks (company_id, upper(regexp_replace(plate, '^\s+|\s+$', '', 'g')));

CREATE TABLE drivers (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id           bigint NOT NULL REFERENCES companies (id),
  name                 text NOT NULL CHECK (btrim(name) <> ''),
  phone                text CHECK (btrim(phone) <> ''),
  -- The Telegram account the driver signs in with, when there is one: the optional 1:1 with a membership
  -- (section 4). The card exists without an account, and a membership has at most one card (the UNIQUE below).
  -- That the membership's role is 'driver' is checked by the code that links them and by the code that changes roles.
  user_id              bigint,
  -- US cents; what a new trip of this driver starts with.
  default_salary_minor bigint NOT NULL DEFAULT 0 CHECK (default_salary_minor >= 0),
  onec_code            text,
  is_active            boolean NOT NULL DEFAULT true,
  created_at           timestamptz NOT NULL DEFAULT now(),
  created_by           bigint,
  UNIQUE (company_id, id),
  CONSTRAINT drivers_member_key UNIQUE (company_id, user_id),
  -- company_id is NOT NULL, so the pair is checked whenever user_id is filled (rule 11).
  CONSTRAINT drivers_member_fkey FOREIGN KEY (company_id, user_id) REFERENCES memberships (company_id, user_id),
  FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id)
);

CREATE TABLE clients (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id bigint NOT NULL REFERENCES companies (id),
  name       text NOT NULL CHECK (btrim(name) <> ''),
  phone      text CHECK (btrim(phone) <> ''),
  onec_code  text,
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by bigint,
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id)
);

CREATE TABLE cities (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id bigint NOT NULL REFERENCES companies (id),
  name_ru    text NOT NULL CHECK (btrim(name_ru) <> ''),
  name_uz    text NOT NULL CHECK (btrim(name_uz) <> ''),
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by bigint,
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id)
);

CREATE TRIGGER trucks_audit
  AFTER INSERT OR UPDATE OR DELETE ON trucks
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');

CREATE TRIGGER drivers_audit
  AFTER INSERT OR UPDATE OR DELETE ON drivers
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');

CREATE TRIGGER clients_audit
  AFTER INSERT OR UPDATE OR DELETE ON clients
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');

CREATE TRIGGER cities_audit
  AFTER INSERT OR UPDATE OR DELETE ON cities
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');
