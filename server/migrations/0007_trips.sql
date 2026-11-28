-- Trips and loads, and what the journal postponed until they came.
-- See docs/data-model.md, sections 1, 3.4, 4, 5.3, 5.4, 5.5 and 7.
--
-- A trip is a round: a truck leaves the base with a driver and comes back. It is also the fact "this driver on this
-- truck at this time" (section 3.4), so there is no other link between drivers and trucks. Inside a trip there are
-- loads, one per client; a load accrues the client's debt and the trip's income with one document of the journal.
--
-- What the database keeps here, whatever the code above it does:
--   * a truck and a driver have at most one trip in transit;
--   * a trip is born 'created' and its status moves forward one step at a time;
--   * the truck and the driver of a trip change only while it is 'created' (and, by the foreign keys below, only
--     while nothing names the trip together with them);
--   * a load never moves to another trip or to another client;
--   * a document, a line, an expense and a mirror row name a trip and a load of their own company, and the pairs
--     agree: the truck of a line is the truck of its trip, the trip of a line is the trip of its load, the client of
--     an accrual is the client of its load, a wallet expense in a trip is paid by the driver of that trip.
--
-- Migration 0006 kept the columns trip_id and load_id empty with CHECKs named `<table>_no_trips_yet`. They are dropped
-- here and the foreign keys are added. Every row written before this migration has those columns empty (the CHECKs
-- saw to it), so the keys are valid from the start. `outbox_messages_no_attachments_yet` stays: ticket 12 lifts it.

-- ---------------------------------------------------------------------------------------------------------------
-- trips

CREATE TABLE trips (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id         bigint NOT NULL REFERENCES companies (id),
  -- What people call the trip: "trip 14". The server proposes the next one, a person may change it.
  number             integer NOT NULL CONSTRAINT trips_number_check CHECK (number > 0),
  truck_id           bigint NOT NULL,
  driver_id          bigint NOT NULL,
  status             text NOT NULL DEFAULT 'created'
                       CONSTRAINT trips_status_check CHECK (status IN ('created', 'in_transit', 'closed_by_driver', 'confirmed')),
  -- The driver's pay for the trip, in US cents. Accrued when the owner confirms the trip.
  salary_minor       bigint NOT NULL DEFAULT 0 CONSTRAINT trips_salary_check CHECK (salary_minor >= 0),
  odometer_start_km  integer CONSTRAINT trips_odometer_start_check CHECK (odometer_start_km >= 0),
  odometer_end_km    integer CONSTRAINT trips_odometer_end_check CHECK (odometer_end_km >= 0),
  -- The day the truck left: filled from the moment the trip is in transit.
  started_on         date,
  closed_at          timestamptz,
  closed_by          bigint,
  confirmed_at       timestamptz,
  confirmed_by       bigint,
  -- The accrual of the salary: empty until the trip is confirmed, and for a salary of zero.
  salary_document_id uuid,
  salary_kind        text CONSTRAINT trips_salary_kind_check CHECK (salary_kind = 'salary_accrual'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  created_by         bigint,
  CONSTRAINT trips_company_id_key UNIQUE (company_id, id),
  CONSTRAINT trips_number_key UNIQUE (company_id, number),
  -- What the other tables reference, so that a row which names a trip and a truck (or a driver) names the trip's own.
  CONSTRAINT trips_truck_key UNIQUE (company_id, id, truck_id),
  CONSTRAINT trips_driver_key UNIQUE (company_id, id, driver_id),
  CONSTRAINT trips_truck_fkey FOREIGN KEY (company_id, truck_id) REFERENCES trucks (company_id, id),
  CONSTRAINT trips_driver_fkey FOREIGN KEY (company_id, driver_id) REFERENCES drivers (company_id, id),
  -- People through their membership; company_id is NOT NULL, so each pair is checked whenever it is filled (rule 11).
  CONSTRAINT trips_closed_by_fkey FOREIGN KEY (company_id, closed_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT trips_confirmed_by_fkey FOREIGN KEY (company_id, confirmed_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT trips_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  -- 1:1 with the accrual of the salary: a document of this company and of this kind. The kind stands beside the
  -- pointer exactly when the pointer is filled, or the triple would not be checked at all (rule 11).
  CONSTRAINT trips_salary_document_key UNIQUE (salary_document_id),
  CONSTRAINT trips_salary_document_check CHECK ((salary_document_id IS NULL) = (salary_kind IS NULL)),
  CONSTRAINT trips_salary_document_fkey FOREIGN KEY (company_id, salary_document_id, salary_kind)
    REFERENCES documents (company_id, id, kind) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT trips_odometer_check CHECK (odometer_end_km >= odometer_start_km),
  -- What the status says and what the columns say are one thing.
  CONSTRAINT trips_started_check CHECK ((status = 'created') = (started_on IS NULL)),
  CONSTRAINT trips_closed_check CHECK ((status IN ('closed_by_driver', 'confirmed')) = (closed_at IS NOT NULL)),
  CONSTRAINT trips_closed_by_check CHECK (closed_by IS NULL OR closed_at IS NOT NULL),
  CONSTRAINT trips_confirmed_check CHECK ((status = 'confirmed') = (confirmed_at IS NOT NULL)),
  CONSTRAINT trips_confirmed_by_check CHECK (confirmed_by IS NULL OR confirmed_at IS NOT NULL),
  CONSTRAINT trips_salary_confirmed_check CHECK (salary_document_id IS NULL OR status = 'confirmed')
);

-- One trip in transit per truck and per driver: that is why a driver's expense finds its trip by itself.
CREATE UNIQUE INDEX trips_truck_in_transit_key ON trips (company_id, truck_id) WHERE status = 'in_transit';
CREATE UNIQUE INDEX trips_driver_in_transit_key ON trips (company_id, driver_id) WHERE status = 'in_transit';

-- A trip is born 'created' and goes created -> in_transit -> closed_by_driver -> confirmed, one step at a time and
-- never back. Its truck and its driver change only while it is 'created': afterwards the trip is the record of who
-- drove what. A trip does not move to another company.
CREATE FUNCTION trips_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  steps CONSTANT text[] := ARRAY['created', 'in_transit', 'closed_by_driver', 'confirmed'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'created' THEN
      RAISE EXCEPTION 'a new trip is created, not %', NEW.status
        USING ERRCODE = 'check_violation', CONSTRAINT = 'trips_status_step';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.company_id <> OLD.company_id THEN
    RAISE EXCEPTION 'trip %: a trip does not move to another company', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trips_company_fixed';
  END IF;
  -- A status that is no status at all is left to trips_status_check.
  IF NEW.status <> OLD.status AND array_position(steps, NEW.status) <> array_position(steps, OLD.status) + 1 THEN
    RAISE EXCEPTION 'trip %: the status goes one step forward at a time, not from % to %', OLD.id, OLD.status, NEW.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trips_status_step';
  END IF;
  IF OLD.status <> 'created' AND (NEW.truck_id <> OLD.truck_id OR NEW.driver_id <> OLD.driver_id) THEN
    RAISE EXCEPTION 'trip %: the truck and the driver change only while the trip is created, and it is %', OLD.id, OLD.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trips_crew_fixed';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trips_guard
  BEFORE INSERT OR UPDATE ON trips
  FOR EACH ROW EXECUTE FUNCTION trips_guard();

-- The earlier values of the number, the salary and the odometer, and every step of the status.
CREATE TRIGGER trips_audit
  AFTER INSERT OR UPDATE OR DELETE ON trips
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');

-- ---------------------------------------------------------------------------------------------------------------
-- loads

-- A load: one haul for one client inside a trip, or (kind 'opening') what a client owed on the day the books began,
-- kept as a load without a trip so payments and overdue debts work the same for old debts as for new ones.
-- The form of section 4: its own permanent id (made by the client) and a pointer at its current accrual document.
CREATE TABLE loads (
  id                  uuid PRIMARY KEY,
  company_id          bigint NOT NULL REFERENCES companies (id),
  kind                text NOT NULL CONSTRAINT loads_kind_check CHECK (kind IN ('trip', 'opening')),
  trip_id             bigint,
  client_id           bigint NOT NULL,
  from_city_id        bigint,
  to_city_id          bigint,
  -- The day the client owes from.
  load_date           date NOT NULL,
  amount_minor        bigint NOT NULL CONSTRAINT loads_amount_check CHECK (amount_minor > 0),
  currency_code       text NOT NULL,
  accrual_document_id uuid NOT NULL,
  accrual_kind        text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  created_by          bigint,
  CONSTRAINT loads_company_id_key UNIQUE (company_id, id),
  -- What the other tables reference: a line or an expense that names a load and a trip names the load's own trip,
  -- an accrual names the load's own client, an allocation of a payment the load's own client and currency.
  CONSTRAINT loads_trip_key UNIQUE (company_id, id, trip_id),
  CONSTRAINT loads_client_key UNIQUE (company_id, id, client_id),
  CONSTRAINT loads_client_currency_key UNIQUE (company_id, id, client_id, currency_code),
  CONSTRAINT loads_trip_fkey FOREIGN KEY (company_id, trip_id) REFERENCES trips (company_id, id),
  CONSTRAINT loads_client_fkey FOREIGN KEY (company_id, client_id) REFERENCES clients (company_id, id),
  CONSTRAINT loads_from_city_fkey FOREIGN KEY (company_id, from_city_id) REFERENCES cities (company_id, id),
  CONSTRAINT loads_to_city_fkey FOREIGN KEY (company_id, to_city_id) REFERENCES cities (company_id, id),
  CONSTRAINT loads_currency_fkey FOREIGN KEY (company_id, currency_code) REFERENCES company_currencies (company_id, currency_code),
  CONSTRAINT loads_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  -- 1:1 with the accrual: a document of this company and of the kind the load asks for. Deferred: the load, the
  -- document and its lines go in in one transaction (the lines name the load, so the load goes first).
  CONSTRAINT loads_accrual_document_key UNIQUE (accrual_document_id),
  CONSTRAINT loads_accrual_document_fkey FOREIGN KEY (company_id, accrual_document_id, accrual_kind)
    REFERENCES documents (company_id, id, kind) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT loads_accrual_kind_check CHECK (accrual_kind = CASE kind WHEN 'trip' THEN 'load_accrual' ELSE 'opening_balance' END),
  -- A load of a trip has its trip and its route; an opening debt has neither.
  CONSTRAINT loads_trip_check CHECK ((kind = 'trip') = (trip_id IS NOT NULL)),
  CONSTRAINT loads_cities_check CHECK (CASE kind
    WHEN 'trip' THEN from_city_id IS NOT NULL AND to_city_id IS NOT NULL
    ELSE from_city_id IS NULL AND to_city_id IS NULL
  END),
  CONSTRAINT loads_cities_differ_check CHECK (from_city_id <> to_city_id)
);

-- The loads of a trip.
CREATE INDEX loads_trip_idx ON loads (company_id, trip_id);
-- The age of the debts of a client.
CREATE INDEX loads_client_date_idx ON loads (company_id, client_id, load_date);

-- A load stays in its trip and with its client: the lines of the journal name the load together with both, and those
-- lines never change. Moving a load to another trip, or to another client, is a cancellation and a new load.
CREATE FUNCTION loads_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.company_id <> OLD.company_id THEN
    RAISE EXCEPTION 'load %: a load does not move to another company', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'loads_company_fixed';
  END IF;
  IF NEW.trip_id IS DISTINCT FROM OLD.trip_id THEN
    RAISE EXCEPTION 'load %: a load does not move to another trip; cancel it and add a new one', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'loads_trip_fixed';
  END IF;
  IF NEW.client_id <> OLD.client_id THEN
    RAISE EXCEPTION 'load %: a load does not move to another client; cancel it and add a new one', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'loads_client_fixed';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER loads_guard
  BEFORE UPDATE ON loads
  FOR EACH ROW EXECUTE FUNCTION loads_guard();

-- The earlier route, date, amount and currency of a load, and every document it has pointed at.
CREATE TRIGGER loads_audit
  AFTER INSERT OR UPDATE OR DELETE ON loads
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');

-- The loads that stand: those whose accrual is not hidden. A cancelled load keeps pointing at its hidden accrual, and
-- that is how it is known as cancelled.
CREATE VIEW live_loads AS
  SELECT l.id, l.company_id, l.kind, l.trip_id, l.client_id, l.from_city_id, l.to_city_id, l.load_date, l.amount_minor,
         l.currency_code, l.accrual_document_id, l.accrual_kind, l.created_at, l.created_by
    FROM loads l
    JOIN documents d ON d.company_id = l.company_id AND d.id = l.accrual_document_id
   WHERE d.hidden_at IS NULL;

-- ---------------------------------------------------------------------------------------------------------------
-- What 0006 postponed. Rule 11 of section 1: a composite foreign key with an empty column is not checked, so each
-- optional reference has a key of its own (the pair with company_id, which is never empty), and a CHECK makes every
-- pair that must agree complete.

-- documents: the trip, and that the truck of the document is the truck of its trip. documents_trip_truck_check
-- (0006) already says that a document with a trip has a truck.
ALTER TABLE documents
  DROP CONSTRAINT documents_no_trips_yet,
  ADD CONSTRAINT documents_trip_fkey FOREIGN KEY (company_id, trip_id) REFERENCES trips (company_id, id),
  ADD CONSTRAINT documents_trip_truck_fkey FOREIGN KEY (company_id, trip_id, truck_id) REFERENCES trips (company_id, id, truck_id);

-- The documents of a trip: its mirror, and the check of the keys above when a trip changes its truck.
CREATE INDEX documents_trip_idx ON documents (company_id, trip_id) WHERE trip_id IS NOT NULL;

-- entry_lines: each dimension singly, and the pairs.
--   * (trip, truck) -> trips: an expense of a trip is not written on another truck. For income, expense and
--     fx_difference a trip comes with its truck (entry_lines_trip_truck_check), so the pair is always checked there;
--     driver_payable names a trip without a truck and is held by the single key.
--   * (load, trip) -> loads: the income of a load does not land in another trip. An expense that names a load names
--     its trip (entry_lines_load_trip_check); income always names both.
--   * (load, client) -> loads: the accrual of a load does not name another client. The line of a client's debt
--     always has its client.
-- The two CHECKs say again, by name, what entry_lines_dimensions_check (0006) already holds per account: the keys
-- above depend on them, and they must outlive any rewriting of the table of accounts.
ALTER TABLE entry_lines
  DROP CONSTRAINT entry_lines_no_trips_yet,
  ADD CONSTRAINT entry_lines_trip_fkey FOREIGN KEY (company_id, trip_id) REFERENCES trips (company_id, id),
  ADD CONSTRAINT entry_lines_load_fkey FOREIGN KEY (company_id, load_id) REFERENCES loads (company_id, id),
  ADD CONSTRAINT entry_lines_trip_truck_fkey FOREIGN KEY (company_id, trip_id, truck_id) REFERENCES trips (company_id, id, truck_id),
  ADD CONSTRAINT entry_lines_load_trip_fkey FOREIGN KEY (company_id, load_id, trip_id) REFERENCES loads (company_id, id, trip_id),
  ADD CONSTRAINT entry_lines_load_client_fkey FOREIGN KEY (company_id, load_id, client_id) REFERENCES loads (company_id, id, client_id),
  ADD CONSTRAINT entry_lines_trip_truck_check CHECK (account NOT IN ('income', 'expense', 'fx_difference') OR trip_id IS NULL OR truck_id IS NOT NULL),
  ADD CONSTRAINT entry_lines_load_trip_check CHECK (account <> 'expense' OR load_id IS NULL OR trip_id IS NOT NULL);

-- expenses: the trip and the load singly, and the pairs. expenses_scope_dimensions_check (0006) gives an expense of a
-- trip its truck, expenses_load_trip_check gives an expense with a load its trip, so both pairs are always checked.
-- The driver is filled exactly on an expense paid from a wallet (expenses_driver_check), so the third pair says: a
-- wallet expense in a trip is paid by the driver of that trip.
ALTER TABLE expenses
  DROP CONSTRAINT expenses_no_trips_yet,
  ADD CONSTRAINT expenses_trip_fkey FOREIGN KEY (company_id, trip_id) REFERENCES trips (company_id, id),
  ADD CONSTRAINT expenses_load_fkey FOREIGN KEY (company_id, load_id) REFERENCES loads (company_id, id),
  ADD CONSTRAINT expenses_trip_truck_fkey FOREIGN KEY (company_id, trip_id, truck_id) REFERENCES trips (company_id, id, truck_id),
  ADD CONSTRAINT expenses_load_trip_fkey FOREIGN KEY (company_id, load_id, trip_id) REFERENCES loads (company_id, id, trip_id),
  ADD CONSTRAINT expenses_trip_driver_fkey FOREIGN KEY (company_id, trip_id, driver_id) REFERENCES trips (company_id, id, driver_id);

-- The expenses of a trip, as its page lists them.
CREATE INDEX expenses_trip_idx ON expenses (company_id, trip_id) WHERE trip_id IS NOT NULL;

-- outbox_messages: an event about a trip (a driver closing it makes no document) names a trip of the company.
-- outbox_messages_no_attachments_yet stays until the attachments come (ticket 12).
ALTER TABLE outbox_messages
  DROP CONSTRAINT outbox_messages_no_trips_yet,
  ADD CONSTRAINT outbox_messages_trip_fkey FOREIGN KEY (company_id, trip_id) REFERENCES trips (company_id, id);
