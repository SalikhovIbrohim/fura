-- Diesel by coupons with a QR code (docs/spec.md, section 23; docs/data-model.md, 5.4 and 5.5).
--
-- The owner buys a sheet of coupons from a chain of filling stations; the sheet is read by his phone and only the
-- codes come here. A driver on the road asks for litres, the owner agrees, and the coupons that expire first become
-- the driver's. He shows the QR at the station and says "filled up": that is the expense of the trip.
--
-- THE CODE OF A COUPON IS MONEY: whoever knows it fills up. So the codes stand in a table of their own, coupon_codes,
-- and that table alone has no audit trigger: audit_row writes whole rows into audit_log, which the history and the
-- backups of the history show. Everything else about a coupon (whose it is, what it cost, what became of it) is in
-- `coupons`, which has no code in it and is audited as every table is. No message raised here names a code.
--
-- MONEY. Coupons are a stock, not an expense, on an account of their own ('coupon_stock': the tank of the company will
-- be another account, so the two never mix). It is not revalued: a coupon is worth what it was bought for.
--   coupon_purchase  Dr coupon_stock / Cr cash
--   coupon_use       Dr expense (the diesel; the trip and its truck) / Cr coupon_stock      the driver's wallet untouched
--   coupon_expired   Dr expense (the company; "expired coupons") / Cr coupon_stock
-- Handing coupons to a driver moves no money and writes no document.
--
-- What the database keeps here, whatever the code above it does:
--   * a purchase has exactly the coupons it says, and what they cost sums to its document, in the currency and in cents;
--   * every document of the three kinds that stands is worth exactly the coupons it is about, and one that is reversed
--     is about none, so the account always holds what the coupons that are neither used nor written off cost;
--   * every coupon has its code, and a code is there once in a company;
--   * a coupon is held by a driver through an approved request of that driver on that trip; it goes back before it goes
--     to another; it is used by its holder on that trip; it is never both used and written off;
--   * a request moves forward only: pending -> approved | rejected | cancelled;
--   * a fill is cancelled once, with its document; a purchase is never cancelled, and only its last day changes;
--   * nothing is deleted.

ALTER TABLE documents
  DROP CONSTRAINT documents_kind_check,
  ADD CONSTRAINT documents_kind_check CHECK (kind IN (
    'load_accrual', 'client_payment', 'advance_issue', 'advance_confirm', 'exchange',
    'driver_expense', 'wallet_return', 'cash_expense', 'salary_accrual', 'salary_payout',
    'salary_offset', 'revaluation', 'owner_contribution', 'owner_withdrawal',
    'opening_balance', 'diesel_sale', 'coupon_purchase', 'coupon_use', 'coupon_expired', 'reversal'));

-- As in 0018, and the stock of coupons, which names nothing.
ALTER TABLE entry_lines
  DROP CONSTRAINT entry_lines_account_check,
  ADD CONSTRAINT entry_lines_account_check CHECK (account IN (
    'cash', 'advance_pending', 'driver_wallet', 'client_receivable', 'driver_payable', 'income',
    'expense', 'fx_difference', 'owner_equity', 'coupon_stock')),
  DROP CONSTRAINT entry_lines_dimensions_check,
  ADD CONSTRAINT entry_lines_dimensions_check CHECK (CASE account
    WHEN 'cash'              THEN num_nonnulls(driver_id, client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'coupon_stock'      THEN num_nonnulls(driver_id, client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'owner_equity'      THEN num_nonnulls(driver_id, client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'advance_pending'   THEN driver_id IS NOT NULL AND num_nonnulls(client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'driver_wallet'     THEN driver_id IS NOT NULL AND num_nonnulls(client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'client_receivable' THEN client_id IS NOT NULL AND num_nonnulls(driver_id, trip_id, truck_id, category_id) = 0
    WHEN 'driver_payable'    THEN driver_id IS NOT NULL AND num_nonnulls(client_id, truck_id, load_id, category_id) = 0
    WHEN 'income'            THEN num_nonnulls(trip_id, truck_id) = 2 AND num_nonnulls(driver_id, client_id, category_id) = 0
    WHEN 'expense'           THEN category_id IS NOT NULL AND client_id IS NULL
                                  AND (trip_id IS NULL OR truck_id IS NOT NULL) AND (load_id IS NULL OR trip_id IS NOT NULL)
    WHEN 'fx_difference'     THEN num_nonnulls(driver_id, client_id, load_id, category_id) = 0
                                  AND (trip_id IS NULL) = (truck_id IS NULL)
    ELSE false
  END);

-- The stock of coupons moves with coupons and with nothing else.
CREATE FUNCTION entry_lines_coupon_stock() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  doc_kind text;
BEGIN
  SELECT COALESCE(target.kind, d.kind) INTO doc_kind
    FROM documents d
    LEFT JOIN documents target ON target.company_id = d.company_id AND target.id = d.reverses_document_id
   WHERE d.id = NEW.document_id;
  IF doc_kind NOT IN ('coupon_purchase', 'coupon_use', 'coupon_expired') THEN
    RAISE EXCEPTION 'the stock of coupons is not moved by a document of kind %', doc_kind
      USING ERRCODE = 'check_violation', CONSTRAINT = 'entry_lines_coupon_stock';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER entry_lines_coupon_stock
  AFTER INSERT ON entry_lines
  FOR EACH ROW WHEN (NEW.account = 'coupon_stock') EXECUTE FUNCTION entry_lines_coupon_stock();

-- The category of what expired unused: the system writes it, as it writes the salary, and makes it the first time a
-- coupon of the company expires (coupons.ts), so a company that buys no coupons never sees it. Nobody picks it.
ALTER TABLE expense_categories
  DROP CONSTRAINT expense_categories_system_code_check,
  ADD CONSTRAINT expense_categories_system_code_check CHECK (system_code IN ('salary', 'other', 'expired_coupons')),
  DROP CONSTRAINT expense_categories_allow_check,
  ADD CONSTRAINT expense_categories_allow_check CHECK (allow_driver OR allow_owner OR COALESCE(system_code IN ('salary', 'expired_coupons'), false));

-- As 0006, and the expired coupons beside the salary.
CREATE OR REPLACE FUNCTION expenses_category_leaf() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  category record;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.category_id IS NOT DISTINCT FROM OLD.category_id THEN RETURN NEW; END IF;
  SELECT is_active, system_code INTO category
    FROM expense_categories
   WHERE company_id = NEW.company_id AND id = NEW.category_id
     FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'expense category % is not a category of company %', NEW.category_id, NEW.company_id
      USING ERRCODE = 'foreign_key_violation', CONSTRAINT = 'expenses_category_fkey';
  END IF;
  IF NOT category.is_active THEN
    RAISE EXCEPTION 'expense category % is switched off', NEW.category_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'expenses_category_active';
  END IF;
  IF COALESCE(category.system_code IN ('salary', 'expired_coupons'), false) THEN
    RAISE EXCEPTION 'expense category % is written by the system: nobody enters an expense of it', NEW.category_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'expenses_category_salary';
  END IF;
  IF EXISTS (SELECT 1 FROM expense_categories WHERE company_id = NEW.company_id AND parent_id = NEW.category_id AND is_active) THEN
    RAISE EXCEPTION 'expense category % has subcategories in use: an expense goes to one of them', NEW.category_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'expenses_category_leaf';
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- The tables

-- A sheet of coupons that was bought.
CREATE TABLE coupon_purchases (
  -- Made by the client: a request sent twice over a bad connection is stored once.
  id            uuid PRIMARY KEY,
  company_id    bigint NOT NULL REFERENCES companies (id),
  document_id   uuid NOT NULL,
  doc_kind      text NOT NULL DEFAULT 'coupon_purchase' CONSTRAINT coupon_purchases_doc_kind_check CHECK (doc_kind = 'coupon_purchase'),
  bought_on     date NOT NULL,
  -- Of one coupon, in thousandths of a litre; every coupon of a sheet is alike.
  liters_milli  bigint NOT NULL CONSTRAINT coupon_purchases_liters_check CHECK (liters_milli > 0),
  coupon_count  integer NOT NULL CONSTRAINT coupon_purchases_count_check CHECK (coupon_count > 0),
  -- For all of them together.
  amount_minor  bigint NOT NULL CONSTRAINT coupon_purchases_amount_check CHECK (amount_minor > 0),
  currency_code text NOT NULL,
  -- The last day the coupons are taken, that day included. The one thing that may be corrected, for all of them at once.
  valid_until   date NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    bigint,
  CONSTRAINT coupon_purchases_company_id_key UNIQUE (company_id, id),
  -- 1:1 with its document. Deferred: the document and the form go in in one transaction.
  CONSTRAINT coupon_purchases_document_key UNIQUE (document_id),
  CONSTRAINT coupon_purchases_document_fkey FOREIGN KEY (company_id, document_id, doc_kind) REFERENCES documents (company_id, id, kind) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT coupon_purchases_currency_fkey FOREIGN KEY (company_id, currency_code) REFERENCES company_currencies (company_id, currency_code),
  CONSTRAINT coupon_purchases_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT coupon_purchases_valid_check CHECK (valid_until >= bought_on)
);

CREATE INDEX coupon_purchases_valid_idx ON coupon_purchases (company_id, valid_until);

-- Litres a driver asks for, or that the owner hands out without being asked.
CREATE TABLE coupon_requests (
  id           uuid PRIMARY KEY,
  company_id   bigint NOT NULL REFERENCES companies (id),
  driver_id    bigint NOT NULL,
  trip_id      bigint NOT NULL,
  -- The owner handed them out himself: it is not a habit of the driver.
  by_owner     boolean NOT NULL DEFAULT false,
  -- Whole coupons already: rounded up when it was asked.
  liters_milli bigint NOT NULL CONSTRAINT coupon_requests_liters_check CHECK (liters_milli > 0),
  status       text NOT NULL DEFAULT 'pending' CONSTRAINT coupon_requests_status_check CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  -- How many coupons were handed out for it.
  coupon_count integer CONSTRAINT coupon_requests_count_check CHECK (coupon_count > 0),
  decided_at   timestamptz,
  decided_by   bigint,
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   bigint,
  CONSTRAINT coupon_requests_company_id_key UNIQUE (company_id, id),
  -- What a coupon in the hands of a driver points at.
  CONSTRAINT coupon_requests_holder_key UNIQUE (company_id, id, driver_id, trip_id),
  -- The trip of the driver.
  CONSTRAINT coupon_requests_trip_driver_fkey FOREIGN KEY (company_id, trip_id, driver_id) REFERENCES trips (company_id, id, driver_id),
  CONSTRAINT coupon_requests_decided_by_fkey FOREIGN KEY (company_id, decided_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT coupon_requests_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT coupon_requests_decided_check CHECK ((status = 'pending') = (decided_at IS NULL) AND (decided_by IS NULL OR decided_at IS NOT NULL)),
  CONSTRAINT coupon_requests_given_check CHECK ((status = 'approved') = (coupon_count IS NOT NULL))
);

CREATE INDEX coupon_requests_status_idx ON coupon_requests (company_id, status, created_at);
CREATE INDEX coupon_requests_driver_idx ON coupon_requests (company_id, driver_id, created_at);
CREATE INDEX coupon_requests_trip_idx ON coupon_requests (company_id, trip_id);

-- "Filled up": which coupons (they point here) and the odometer.
CREATE TABLE coupon_fills (
  id           uuid PRIMARY KEY,
  company_id   bigint NOT NULL REFERENCES companies (id),
  document_id  uuid NOT NULL,
  doc_kind     text NOT NULL DEFAULT 'coupon_use' CONSTRAINT coupon_fills_doc_kind_check CHECK (doc_kind = 'coupon_use'),
  driver_id    bigint NOT NULL,
  trip_id      bigint NOT NULL,
  truck_id     bigint NOT NULL,
  -- As they were filled: they stay when the fill is cancelled and its coupons are the driver's again.
  coupon_count integer NOT NULL CONSTRAINT coupon_fills_count_check CHECK (coupon_count > 0),
  liters_milli bigint NOT NULL CONSTRAINT coupon_fills_liters_check CHECK (liters_milli > 0),
  odometer_km  integer NOT NULL CONSTRAINT coupon_fills_odometer_check CHECK (odometer_km >= 0),
  -- When it happened, by the phone; created_at is when it reached the server.
  happened_at  timestamptz NOT NULL,
  cancelled_at timestamptz,
  cancelled_by bigint,
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   bigint,
  CONSTRAINT coupon_fills_company_id_key UNIQUE (company_id, id),
  CONSTRAINT coupon_fills_holder_key UNIQUE (company_id, id, driver_id, trip_id),
  CONSTRAINT coupon_fills_document_key UNIQUE (document_id),
  CONSTRAINT coupon_fills_document_fkey FOREIGN KEY (company_id, document_id, doc_kind) REFERENCES documents (company_id, id, kind) DEFERRABLE INITIALLY DEFERRED,
  -- The trip of the driver, and the truck of that very trip.
  CONSTRAINT coupon_fills_trip_driver_fkey FOREIGN KEY (company_id, trip_id, driver_id) REFERENCES trips (company_id, id, driver_id),
  CONSTRAINT coupon_fills_trip_truck_fkey FOREIGN KEY (company_id, trip_id, truck_id) REFERENCES trips (company_id, id, truck_id),
  CONSTRAINT coupon_fills_cancelled_by_fkey FOREIGN KEY (company_id, cancelled_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT coupon_fills_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT coupon_fills_cancelled_check CHECK (cancelled_by IS NULL OR cancelled_at IS NOT NULL)
);

CREATE INDEX coupon_fills_trip_idx ON coupon_fills (company_id, trip_id);
CREATE INDEX coupon_fills_driver_idx ON coupon_fills (company_id, driver_id, happened_at);

-- One coupon: what it cost, whose it is, what became of it. NOT its code: see coupon_codes.
CREATE TABLE coupons (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id            bigint NOT NULL REFERENCES companies (id),
  purchase_id           uuid NOT NULL,
  -- Its place on the sheet, from 1.
  number                integer NOT NULL CONSTRAINT coupons_number_check CHECK (number > 0),
  -- Its part of the purchase, in the currency of the purchase and in US cents; the last one takes what is left of the division.
  amount_minor          bigint NOT NULL CONSTRAINT coupons_amount_check CHECK (amount_minor > 0),
  usd_minor             bigint NOT NULL CONSTRAINT coupons_usd_check CHECK (usd_minor > 0),
  -- The driver who holds it, by which request and on which trip; empty: it is with the owner. All of them or none.
  request_id            uuid,
  driver_id             bigint,
  trip_id               bigint,
  given_at              timestamptz,
  -- He has opened it: until then his screen marks it as new.
  seen_at               timestamptz,
  -- Used.
  fill_id               uuid,
  -- Expired unused: the document that wrote it off. The holder stays, for a "filled up" of its last day may still come
  -- from a phone that had no connection.
  write_off_document_id uuid,
  write_off_kind        text CONSTRAINT coupons_write_off_kind_check CHECK (write_off_kind = 'coupon_expired'),
  created_at            timestamptz NOT NULL DEFAULT now(),
  created_by            bigint,
  CONSTRAINT coupons_company_id_key UNIQUE (company_id, id),
  CONSTRAINT coupons_number_key UNIQUE (purchase_id, number),
  CONSTRAINT coupons_purchase_fkey FOREIGN KEY (company_id, purchase_id) REFERENCES coupon_purchases (company_id, id),
  -- The request of that very driver on that very trip; and so with the fill.
  CONSTRAINT coupons_request_fkey FOREIGN KEY (company_id, request_id, driver_id, trip_id) REFERENCES coupon_requests (company_id, id, driver_id, trip_id),
  CONSTRAINT coupons_fill_fkey FOREIGN KEY (company_id, fill_id, driver_id, trip_id) REFERENCES coupon_fills (company_id, id, driver_id, trip_id),
  CONSTRAINT coupons_write_off_fkey FOREIGN KEY (company_id, write_off_document_id, write_off_kind) REFERENCES documents (company_id, id, kind),
  CONSTRAINT coupons_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT coupons_holder_check CHECK (num_nonnulls(request_id, driver_id, trip_id, given_at) IN (0, 4) AND (seen_at IS NULL OR request_id IS NOT NULL)),
  CONSTRAINT coupons_used_check CHECK (fill_id IS NULL OR request_id IS NOT NULL),
  CONSTRAINT coupons_one_end_check CHECK (num_nonnulls(fill_id, write_off_document_id) <= 1),
  CONSTRAINT coupons_write_off_check CHECK ((write_off_document_id IS NULL) = (write_off_kind IS NULL))
);

-- What is neither used nor written off: the free ones, those of a driver.
CREATE INDEX coupons_live_idx ON coupons (company_id, driver_id, purchase_id) WHERE fill_id IS NULL AND write_off_document_id IS NULL;
CREATE INDEX coupons_trip_idx ON coupons (company_id, trip_id) WHERE trip_id IS NOT NULL;
CREATE INDEX coupons_fill_idx ON coupons (fill_id) WHERE fill_id IS NOT NULL;
CREATE INDEX coupons_write_off_idx ON coupons (write_off_document_id) WHERE write_off_document_id IS NOT NULL;

-- The codes, apart from everything else and WITHOUT the audit trigger: see the top of this file. The server hands a
-- code only to the driver who holds the coupon, while it can be used. Written with ON CONFLICT DO NOTHING: the error
-- of a broken unique key quotes the value in its DETAIL, which PostgreSQL writes into its log.
CREATE TABLE coupon_codes (
  coupon_id  bigint PRIMARY KEY,
  company_id bigint NOT NULL REFERENCES companies (id),
  code       text NOT NULL,
  CONSTRAINT coupon_codes_coupon_fkey FOREIGN KEY (company_id, coupon_id) REFERENCES coupons (company_id, id),
  -- The same sheet a second time adds nothing.
  CONSTRAINT coupon_codes_code_key UNIQUE (company_id, code)
);

-- ---------------------------------------------------------------------------------------------------------------
-- What may change

CREATE FUNCTION coupon_purchases_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR to_jsonb(NEW) - 'valid_until' IS DISTINCT FROM to_jsonb(OLD) - 'valid_until' THEN
    RAISE EXCEPTION 'purchase of coupons %: only its last day is ever corrected', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'coupon_purchases_immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION coupon_requests_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  free CONSTANT text[] := ARRAY['status', 'coupon_count', 'decided_at', 'decided_by'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> (CASE WHEN NEW.by_owner THEN 'approved' ELSE 'pending' END) THEN
      RAISE EXCEPTION 'request for coupons %: a driver''s waits for the owner, the owner''s own waits for nobody', NEW.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'coupon_requests_new_check';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' OR to_jsonb(NEW) - free IS DISTINCT FROM to_jsonb(OLD) - free THEN
    RAISE EXCEPTION 'request for coupons %: who asked and for how much does not change', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'coupon_requests_immutable';
  END IF;
  IF OLD.status <> 'pending' AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN
    RAISE EXCEPTION 'request for coupons %: one that is % stays as it is', OLD.id, OLD.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'coupon_requests_status_step';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION coupon_fills_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  free CONSTANT text[] := ARRAY['cancelled_at', 'cancelled_by'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.cancelled_at IS NOT NULL THEN
      RAISE EXCEPTION 'fill %: a new one is not cancelled', NEW.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'coupon_fills_new_check';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' OR to_jsonb(NEW) - free IS DISTINCT FROM to_jsonb(OLD) - free
     OR (OLD.cancelled_at IS NOT NULL AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)) THEN
    RAISE EXCEPTION 'fill %: it is cancelled, once, and never changed', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'coupon_fills_immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION coupons_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  free CONSTANT text[] := ARRAY['request_id', 'driver_id', 'trip_id', 'given_at', 'seen_at', 'fill_id', 'write_off_document_id', 'write_off_kind'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF num_nonnulls(NEW.request_id, NEW.fill_id, NEW.write_off_document_id) > 0 THEN
      RAISE EXCEPTION 'coupon: a new one is with the owner'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'coupons_new_check';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' OR to_jsonb(NEW) - free IS DISTINCT FROM to_jsonb(OLD) - free THEN
    RAISE EXCEPTION 'coupon %: what it is and what it cost does not change', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'coupons_immutable';
  END IF;
  IF NEW.request_id IS DISTINCT FROM OLD.request_id THEN
    -- From the owner to a driver, or back. A used one stays with who used it; a written-off one is handed to nobody.
    IF (NEW.request_id IS NOT NULL AND (OLD.request_id IS NOT NULL OR NEW.write_off_document_id IS NOT NULL)) OR OLD.fill_id IS NOT NULL THEN
      RAISE EXCEPTION 'coupon %: it goes back to the owner before it goes to somebody else', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'coupons_holder_step';
    END IF;
    IF NEW.request_id IS NOT NULL THEN
      PERFORM 1 FROM coupon_requests WHERE company_id = NEW.company_id AND id = NEW.request_id AND status = 'approved';
      IF NOT FOUND THEN
        RAISE EXCEPTION 'coupon %: the owner has not agreed to request %', OLD.id, NEW.request_id
          USING ERRCODE = 'check_violation', CONSTRAINT = 'coupons_request_approved';
      END IF;
    END IF;
  ELSIF NEW.driver_id IS DISTINCT FROM OLD.driver_id OR NEW.trip_id IS DISTINCT FROM OLD.trip_id OR NEW.given_at IS DISTINCT FROM OLD.given_at THEN
    RAISE EXCEPTION 'coupon %: who holds it is what its request says', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'coupons_holder_step';
  END IF;
  IF NEW.fill_id IS DISTINCT FROM OLD.fill_id THEN
    IF OLD.fill_id IS NOT NULL AND NEW.fill_id IS NOT NULL THEN
      RAISE EXCEPTION 'coupon %: it is used once', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'coupons_used_once';
    END IF;
    -- Used by a fill that stands; free of it once that fill is cancelled.
    PERFORM 1 FROM coupon_fills
      WHERE company_id = NEW.company_id AND id = COALESCE(NEW.fill_id, OLD.fill_id) AND (cancelled_at IS NULL) = (NEW.fill_id IS NOT NULL);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'coupon %: it is used by a fill that stands, and let go of by one that is cancelled', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'coupons_fill_step';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION coupon_codes_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'the code of coupon % does not change', OLD.coupon_id
    USING ERRCODE = 'check_violation', CONSTRAINT = 'coupon_codes_immutable';
END;
$$;

CREATE TRIGGER coupon_purchases_guard BEFORE UPDATE OR DELETE ON coupon_purchases FOR EACH ROW EXECUTE FUNCTION coupon_purchases_guard();
CREATE TRIGGER coupon_requests_guard BEFORE INSERT OR UPDATE OR DELETE ON coupon_requests FOR EACH ROW EXECUTE FUNCTION coupon_requests_guard();
CREATE TRIGGER coupon_fills_guard BEFORE INSERT OR UPDATE OR DELETE ON coupon_fills FOR EACH ROW EXECUTE FUNCTION coupon_fills_guard();
CREATE TRIGGER coupons_guard BEFORE INSERT OR UPDATE OR DELETE ON coupons FOR EACH ROW EXECUTE FUNCTION coupons_guard();
CREATE TRIGGER coupon_codes_guard BEFORE UPDATE OR DELETE ON coupon_codes FOR EACH ROW EXECUTE FUNCTION coupon_codes_guard();

CREATE TRIGGER coupon_purchases_no_truncate BEFORE TRUNCATE ON coupon_purchases FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();
CREATE TRIGGER coupon_requests_no_truncate BEFORE TRUNCATE ON coupon_requests FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();
CREATE TRIGGER coupon_fills_no_truncate BEFORE TRUNCATE ON coupon_fills FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();
CREATE TRIGGER coupons_no_truncate BEFORE TRUNCATE ON coupons FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();
CREATE TRIGGER coupon_codes_no_truncate BEFORE TRUNCATE ON coupon_codes FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();

-- Not on coupon_codes: see the top of this file.
CREATE TRIGGER coupon_purchases_audit AFTER INSERT OR UPDATE OR DELETE ON coupon_purchases FOR EACH ROW EXECUTE FUNCTION audit_row('id');
CREATE TRIGGER coupon_requests_audit AFTER INSERT OR UPDATE OR DELETE ON coupon_requests FOR EACH ROW EXECUTE FUNCTION audit_row('id');
CREATE TRIGGER coupon_fills_audit AFTER INSERT OR UPDATE OR DELETE ON coupon_fills FOR EACH ROW EXECUTE FUNCTION audit_row('id');
CREATE TRIGGER coupons_audit AFTER INSERT OR UPDATE OR DELETE ON coupons FOR EACH ROW EXECUTE FUNCTION audit_row('id');

-- ---------------------------------------------------------------------------------------------------------------
-- The coupons and the journal say the same (at commit)

-- A document of the three kinds that stands is worth the coupons it is about: those of the purchase, those of the
-- fill, those it wrote off; how many they are is what the form says. One that is reversed is about none.
CREATE FUNCTION coupon_document_matches(p_document uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  doc    record;
  n      bigint;
  wanted bigint;
  apart  boolean;
BEGIN
  SELECT company_id, kind, hidden_at INTO doc FROM documents WHERE id = p_document;
  IF NOT FOUND OR doc.kind NOT IN ('coupon_purchase', 'coupon_use', 'coupon_expired') THEN RETURN; END IF;
  IF doc.kind = 'coupon_purchase' AND doc.hidden_at IS NOT NULL THEN
    RAISE EXCEPTION 'document %: a purchase of coupons is not cancelled', p_document
      USING ERRCODE = 'check_violation', CONSTRAINT = 'coupon_purchases_stands';
  END IF;

  WITH about AS (
    SELECT p.currency_code, c.amount_minor, c.usd_minor
      FROM coupons c JOIN coupon_purchases p ON p.company_id = c.company_id AND p.id = c.purchase_id
     WHERE c.company_id = doc.company_id
       AND CASE doc.kind
             WHEN 'coupon_purchase' THEN p.document_id = p_document
             WHEN 'coupon_use' THEN c.fill_id = (SELECT f.id FROM coupon_fills f WHERE f.document_id = p_document)
             ELSE c.write_off_document_id = p_document
           END
  ), held AS (
    SELECT currency_code, sum(amount_minor) AS amount, sum(usd_minor) AS usd FROM about GROUP BY currency_code
  ), posted AS (
    SELECT currency_code, sum(amount_minor) * s.sign AS amount, sum(usd_minor) * s.sign AS usd
      FROM entry_lines, (SELECT CASE WHEN doc.kind = 'coupon_purchase' THEN 1 ELSE -1 END AS sign) s
     WHERE document_id = p_document AND account = 'coupon_stock' AND doc.hidden_at IS NULL
     GROUP BY currency_code, s.sign
  )
  SELECT (SELECT count(*) FROM about),
         EXISTS ((SELECT * FROM held EXCEPT SELECT * FROM posted) UNION ALL (SELECT * FROM posted EXCEPT SELECT * FROM held))
    INTO n, apart;
  IF apart OR (n = 0 AND doc.hidden_at IS NULL) THEN
    RAISE EXCEPTION 'document % is not worth the coupons it is about', p_document
      USING ERRCODE = 'check_violation', CONSTRAINT = 'coupons_document_check';
  END IF;

  IF doc.kind = 'coupon_purchase' THEN
    SELECT coupon_count INTO wanted FROM coupon_purchases WHERE document_id = p_document;
  ELSIF doc.kind = 'coupon_use' THEN
    SELECT CASE WHEN cancelled_at IS NULL THEN coupon_count ELSE 0 END INTO wanted FROM coupon_fills WHERE document_id = p_document;
  ELSE
    wanted := n;
  END IF;
  IF wanted IS DISTINCT FROM n THEN
    RAISE EXCEPTION 'document %: its form names % coupon(s), there are %', p_document, wanted, n
      USING ERRCODE = 'check_violation', CONSTRAINT = 'coupons_count_check';
  END IF;
END;
$$;

CREATE FUNCTION coupon_documents_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM coupon_document_matches(NEW.id);
  RETURN NULL;
END;
$$;

CREATE FUNCTION coupon_forms_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM coupon_document_matches(NEW.document_id);
  RETURN NULL;
END;
$$;

CREATE FUNCTION coupons_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM coupon_codes WHERE coupon_id = NEW.id) THEN
      RAISE EXCEPTION 'coupon % has no code', NEW.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'coupons_code_check';
    END IF;
    PERFORM coupon_document_matches(p.document_id) FROM coupon_purchases p WHERE p.id = NEW.purchase_id;
    RETURN NULL;
  END IF;
  -- The document it left and the one it came to.
  IF NEW.fill_id IS DISTINCT FROM OLD.fill_id THEN
    PERFORM coupon_document_matches(f.document_id) FROM coupon_fills f WHERE f.id IN (NEW.fill_id, OLD.fill_id);
  END IF;
  IF NEW.write_off_document_id IS DISTINCT FROM OLD.write_off_document_id THEN
    PERFORM coupon_document_matches(d.id) FROM documents d WHERE d.id IN (NEW.write_off_document_id, OLD.write_off_document_id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER coupon_documents_check
  AFTER INSERT OR UPDATE ON documents
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.kind IN ('coupon_purchase', 'coupon_use', 'coupon_expired')) EXECUTE FUNCTION coupon_documents_check();

CREATE CONSTRAINT TRIGGER coupon_fills_check
  AFTER INSERT OR UPDATE ON coupon_fills
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION coupon_forms_check();

CREATE CONSTRAINT TRIGGER coupons_check
  AFTER INSERT OR UPDATE ON coupons
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION coupons_check();
