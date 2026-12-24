-- The tank of the company: diesel bought for it, filled into the trucks, measured (docs/spec.md, section 30;
-- docs/data-model.md, 5.4 and 5.5).
--
-- MONEY. The diesel in the tank is a stock, not an expense, on an account of its own ('tank_stock'), kept in US dollars
-- alone: litres bought at different prices in different currencies are mixed in one tank, and what goes out costs the
-- average of what is in. It is not revalued. What is owed for diesel is a debt of the journal ('supplier_payable'), in the
-- currency of the purchase, for the stock has to be worth something from the first day; it is paid whole, at the rate
-- it was written at, and what the rate has moved since is an exchange difference.
--   tank_opening      Dr tank_stock / Cr owner_equity
--   tank_arrival      Dr tank_stock / Cr cash, or Cr supplier_payable
--   tank_fill         Dr expense (the diesel; the trip and its truck, or the truck alone) / Cr tank_stock
--   tank_measure      Dr expense (the company; "shortage of diesel") / Cr tank_stock, or the other way for a surplus
--   supplier_payment  Dr supplier_payable / Cr cash, the difference of the rates to fx_difference
--
-- What the database keeps here, whatever the code above it does:
--   * the litres and the money in the tank are never below zero, and an empty tank is worth nothing;
--   * a move that stands is worth exactly what its document carries on tank_stock, and one that is cancelled has a
--     document that is reversed; a move worth nothing (a measure that agrees) has no document;
--   * a purchase on credit has its debt in the journal, and that debt is paid by one document that stands at most;
--   * a truck is filled on a trip of its own, and never without a photo;
--   * what a move says does not change: it is cancelled, once; a purchase that is paid is not cancelled before its payment;
--   * nothing is deleted.

ALTER TABLE documents
  DROP CONSTRAINT documents_kind_check,
  ADD CONSTRAINT documents_kind_check CHECK (kind IN (
    'load_accrual', 'client_payment', 'advance_issue', 'advance_confirm', 'exchange',
    'driver_expense', 'wallet_return', 'cash_expense', 'salary_accrual', 'salary_payout',
    'salary_offset', 'revaluation', 'owner_contribution', 'owner_withdrawal',
    'opening_balance', 'diesel_sale', 'coupon_purchase', 'coupon_use', 'coupon_expired',
    'wallet_setoff', 'wallet_difference',
    'tank_opening', 'tank_arrival', 'tank_fill', 'tank_measure', 'supplier_payment', 'reversal'));

-- As in 0025, and the two accounts of the tank, which name nothing: whose the debt is stands in tank_moves.
ALTER TABLE entry_lines
  DROP CONSTRAINT entry_lines_account_check,
  ADD CONSTRAINT entry_lines_account_check CHECK (account IN (
    'cash', 'advance_pending', 'driver_wallet', 'client_receivable', 'driver_payable', 'income',
    'expense', 'fx_difference', 'owner_equity', 'coupon_stock', 'tank_stock', 'supplier_payable')),
  ADD CONSTRAINT entry_lines_tank_stock_check CHECK (account <> 'tank_stock' OR currency_code = 'USD'),
  DROP CONSTRAINT entry_lines_dimensions_check,
  ADD CONSTRAINT entry_lines_dimensions_check CHECK (CASE account
    WHEN 'cash'              THEN num_nonnulls(driver_id, client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'coupon_stock'      THEN num_nonnulls(driver_id, client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'tank_stock'        THEN num_nonnulls(driver_id, client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'supplier_payable'  THEN num_nonnulls(driver_id, client_id, trip_id, truck_id, load_id, category_id) = 0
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

-- The two accounts move with the tank and with nothing else.
CREATE FUNCTION entry_lines_tank() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  doc_kind text;
BEGIN
  SELECT COALESCE(target.kind, d.kind) INTO doc_kind
    FROM documents d
    LEFT JOIN documents target ON target.company_id = d.company_id AND target.id = d.reverses_document_id
   WHERE d.id = NEW.document_id;
  IF NOT (CASE NEW.account WHEN 'tank_stock' THEN doc_kind IN ('tank_opening', 'tank_arrival', 'tank_fill', 'tank_measure')
                           ELSE doc_kind IN ('tank_arrival', 'supplier_payment') END) THEN
    RAISE EXCEPTION '% is not moved by a document of kind %', NEW.account, doc_kind
      USING ERRCODE = 'check_violation', CONSTRAINT = 'entry_lines_tank';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER entry_lines_tank
  AFTER INSERT ON entry_lines
  FOR EACH ROW WHEN (NEW.account IN ('tank_stock', 'supplier_payable')) EXECUTE FUNCTION entry_lines_tank();

-- What the measure did not find: the system writes it, as it writes the shortage of a driver, and makes the category the
-- first time a company needs it (tank.ts).
ALTER TABLE expense_categories
  DROP CONSTRAINT expense_categories_system_code_check,
  ADD CONSTRAINT expense_categories_system_code_check CHECK (system_code IN ('salary', 'other', 'expired_coupons', 'shortage', 'fuel_shortage')),
  DROP CONSTRAINT expense_categories_allow_check,
  ADD CONSTRAINT expense_categories_allow_check CHECK (allow_driver OR allow_owner OR COALESCE(system_code IN ('salary', 'expired_coupons', 'shortage', 'fuel_shortage'), false));

-- As 0027, and the shortage of diesel beside them.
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
  IF COALESCE(category.system_code IN ('salary', 'expired_coupons', 'shortage', 'fuel_shortage'), false) THEN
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

-- Whom the diesel of the tank is bought from: offered in the form of the tank, and not to a driver who writes down who
-- paid for his passage (as is_dispatcher, 0030).
ALTER TABLE suppliers ADD COLUMN is_fuel boolean NOT NULL DEFAULT false;

-- ---------------------------------------------------------------------------------------------------------------
-- The tables

-- What happened to the tank. The litres and the cents are signed: into the tank is plus.
CREATE TABLE tank_moves (
  -- Made by the client: a request sent twice over a bad connection is stored once.
  id                  uuid PRIMARY KEY,
  company_id          bigint NOT NULL REFERENCES companies (id),
  kind                text NOT NULL CONSTRAINT tank_moves_kind_check CHECK (kind IN ('opening', 'arrival', 'fill', 'measure')),
  -- Empty when the move is worth nothing: a document is about money.
  document_id         uuid,
  doc_kind            text,
  moved_on            date NOT NULL,
  liters_milli        bigint NOT NULL,
  -- By the average of the tank at the moment it was written.
  usd_minor           bigint NOT NULL,
  -- Of a fill.
  truck_id            bigint,
  trip_id             bigint,
  -- Of an arrival: from whom, for how much, and whether it was owed at first; of an opening the sum alone.
  supplier_id         bigint,
  amount_minor        bigint,
  currency_code       text,
  on_credit           boolean NOT NULL DEFAULT false,
  -- The document that paid the debt.
  payment_document_id uuid,
  payment_kind        text CONSTRAINT tank_moves_payment_kind_check CHECK (payment_kind = 'supplier_payment'),
  -- Of a measure: what the books said before it.
  book_liters_milli   bigint CONSTRAINT tank_moves_book_check CHECK (book_liters_milli >= 0),
  cancelled_at        timestamptz,
  cancelled_by        bigint,
  created_at          timestamptz NOT NULL DEFAULT now(),
  created_by          bigint,
  CONSTRAINT tank_moves_company_id_key UNIQUE (company_id, id),
  -- 1:1 with its document. Deferred: the document and the form go in in one transaction.
  CONSTRAINT tank_moves_document_key UNIQUE (document_id),
  CONSTRAINT tank_moves_document_fkey FOREIGN KEY (company_id, document_id, doc_kind) REFERENCES documents (company_id, id, kind) DEFERRABLE INITIALLY DEFERRED,
  -- One payment, one debt.
  CONSTRAINT tank_moves_payment_key UNIQUE (payment_document_id),
  CONSTRAINT tank_moves_payment_fkey FOREIGN KEY (company_id, payment_document_id, payment_kind) REFERENCES documents (company_id, id, kind) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT tank_moves_truck_fkey FOREIGN KEY (company_id, truck_id) REFERENCES trucks (company_id, id),
  -- The trip of that very truck.
  CONSTRAINT tank_moves_trip_truck_fkey FOREIGN KEY (company_id, trip_id, truck_id) REFERENCES trips (company_id, id, truck_id),
  CONSTRAINT tank_moves_supplier_fkey FOREIGN KEY (company_id, supplier_id) REFERENCES suppliers (company_id, id),
  CONSTRAINT tank_moves_currency_fkey FOREIGN KEY (company_id, currency_code) REFERENCES company_currencies (company_id, currency_code),
  CONSTRAINT tank_moves_cancelled_by_fkey FOREIGN KEY (company_id, cancelled_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT tank_moves_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT tank_moves_document_check CHECK ((document_id IS NULL) = (usd_minor = 0) AND (document_id IS NULL) = (doc_kind IS NULL) AND (doc_kind IS NULL OR doc_kind = 'tank_' || kind)),
  CONSTRAINT tank_moves_sign_check CHECK (CASE kind
    WHEN 'fill' THEN liters_milli < 0 AND usd_minor <= 0
    WHEN 'measure' THEN sign(liters_milli) * sign(usd_minor) >= 0 AND (liters_milli <> 0 OR usd_minor = 0)
    ELSE liters_milli > 0 AND usd_minor > 0 END),
  CONSTRAINT tank_moves_fill_check CHECK ((kind = 'fill') = (truck_id IS NOT NULL) AND (trip_id IS NULL OR truck_id IS NOT NULL)),
  CONSTRAINT tank_moves_bought_check CHECK ((kind = 'arrival') = (supplier_id IS NOT NULL) AND (kind IN ('arrival', 'opening')) = (amount_minor IS NOT NULL)
    AND (amount_minor IS NULL) = (currency_code IS NULL) AND (amount_minor IS NULL OR amount_minor > 0) AND (kind = 'arrival' OR NOT on_credit)),
  CONSTRAINT tank_moves_measure_check CHECK ((kind = 'measure') = (book_liters_milli IS NOT NULL) AND (book_liters_milli IS NULL OR book_liters_milli + liters_milli >= 0)),
  CONSTRAINT tank_moves_paid_check CHECK ((payment_document_id IS NULL) = (payment_kind IS NULL) AND (payment_document_id IS NULL OR (on_credit AND cancelled_at IS NULL))),
  CONSTRAINT tank_moves_cancelled_check CHECK (cancelled_by IS NULL OR cancelled_at IS NOT NULL)
);

CREATE INDEX tank_moves_day_idx ON tank_moves (company_id, moved_on, created_at);
CREATE INDEX tank_moves_truck_idx ON tank_moves (company_id, truck_id) WHERE truck_id IS NOT NULL;
CREATE INDEX tank_moves_trip_idx ON tank_moves (company_id, trip_id) WHERE trip_id IS NOT NULL;
CREATE INDEX tank_moves_debt_idx ON tank_moves (company_id, supplier_id) WHERE on_credit AND payment_document_id IS NULL AND cancelled_at IS NULL;
-- What was in the tank when the books began is said once.
CREATE UNIQUE INDEX tank_moves_opening_key ON tank_moves (company_id) WHERE kind = 'opening' AND cancelled_at IS NULL;

-- The photo of a fill, as the phone made it small. In a table of its own and WITHOUT the audit trigger: audit_row writes
-- whole rows, and the row here is the picture; it never changes, so there is nothing to keep of it.
CREATE TABLE tank_photos (
  move_id    uuid PRIMARY KEY,
  company_id bigint NOT NULL REFERENCES companies (id),
  mime_type  text NOT NULL CONSTRAINT tank_photos_mime_check CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  bytes      bytea NOT NULL CONSTRAINT tank_photos_size_check CHECK (octet_length(bytes) BETWEEN 1 AND 3145728),
  CONSTRAINT tank_photos_move_fkey FOREIGN KEY (company_id, move_id) REFERENCES tank_moves (company_id, id)
);

-- ---------------------------------------------------------------------------------------------------------------
-- What may change

CREATE FUNCTION tank_moves_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  free CONSTANT text[] := ARRAY['cancelled_at', 'cancelled_by', 'payment_document_id', 'payment_kind'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF num_nonnulls(NEW.cancelled_at, NEW.payment_document_id) > 0 THEN
      RAISE EXCEPTION 'move of the tank %: a new one is neither cancelled nor paid', NEW.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'tank_moves_new_check';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' OR to_jsonb(NEW) - free IS DISTINCT FROM to_jsonb(OLD) - free
     OR (OLD.cancelled_at IS NOT NULL AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)) THEN
    RAISE EXCEPTION 'move of the tank %: it is cancelled, once, and never changed', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'tank_moves_immutable';
  END IF;
  IF OLD.payment_document_id IS NOT NULL AND NEW.payment_document_id IS NOT NULL AND NEW.payment_document_id <> OLD.payment_document_id THEN
    RAISE EXCEPTION 'move of the tank %: its payment is cancelled before another', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'tank_moves_paid_once';
  END IF;
  IF OLD.payment_document_id IS NOT NULL AND NEW.cancelled_at IS NOT NULL THEN
    RAISE EXCEPTION 'move of the tank %: its payment is cancelled first', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'tank_moves_paid';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION tank_photos_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'the photo of the fill % does not change', OLD.move_id
    USING ERRCODE = 'check_violation', CONSTRAINT = 'tank_photos_immutable';
END;
$$;

CREATE TRIGGER tank_moves_guard BEFORE INSERT OR UPDATE OR DELETE ON tank_moves FOR EACH ROW EXECUTE FUNCTION tank_moves_guard();
CREATE TRIGGER tank_photos_guard BEFORE UPDATE OR DELETE ON tank_photos FOR EACH ROW EXECUTE FUNCTION tank_photos_guard();
CREATE TRIGGER tank_moves_no_truncate BEFORE TRUNCATE ON tank_moves FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();
CREATE TRIGGER tank_photos_no_truncate BEFORE TRUNCATE ON tank_photos FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();
CREATE TRIGGER tank_moves_audit AFTER INSERT OR UPDATE OR DELETE ON tank_moves FOR EACH ROW EXECUTE FUNCTION audit_row('id');

-- ---------------------------------------------------------------------------------------------------------------
-- The tank and the journal say the same (at commit)

CREATE FUNCTION tank_document_matches(p_document uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  doc  record;
  move record;
  held record;
BEGIN
  SELECT company_id, kind, hidden_at INTO doc FROM documents WHERE id = p_document;
  IF NOT FOUND OR doc.kind NOT IN ('tank_opening', 'tank_arrival', 'tank_fill', 'tank_measure', 'supplier_payment') THEN RETURN; END IF;
  SELECT * INTO move FROM tank_moves WHERE company_id = doc.company_id AND (document_id = p_document OR payment_document_id = p_document);
  IF doc.kind = 'supplier_payment' THEN
    IF (doc.hidden_at IS NULL) IS DISTINCT FROM (move.id IS NOT NULL) THEN
      RAISE EXCEPTION 'document %: a payment that stands pays one debt, and one that is cancelled none', p_document
        USING ERRCODE = 'check_violation', CONSTRAINT = 'tank_payment_check';
    END IF;
  ELSIF move.id IS NULL OR (doc.hidden_at IS NULL) IS DISTINCT FROM (move.cancelled_at IS NULL) THEN
    RAISE EXCEPTION 'document %: it stands exactly while its move of the tank does', p_document
      USING ERRCODE = 'check_violation', CONSTRAINT = 'tank_document_check';
  END IF;
  IF move.id IS NULL THEN RETURN; END IF;
  SELECT COALESCE(sum(usd_minor) FILTER (WHERE account = 'tank_stock'), 0) AS stock,
         COALESCE(sum(amount_minor) FILTER (WHERE account = 'supplier_payable' AND currency_code = move.currency_code), 0) AS owed,
         count(*) FILTER (WHERE account = 'supplier_payable' AND currency_code IS DISTINCT FROM move.currency_code) AS strange,
         COALESCE(sum(usd_minor) FILTER (WHERE account = 'supplier_payable'), 0) AS owed_usd
    INTO held FROM entry_lines WHERE document_id = p_document;
  IF doc.kind = 'supplier_payment' THEN
    IF held.owed <> move.amount_minor OR held.strange > 0
       OR held.owed_usd <> (SELECT -sum(usd_minor) FROM entry_lines WHERE document_id = move.document_id AND account = 'supplier_payable') THEN
      RAISE EXCEPTION 'document %: the debt is paid whole, at what it was written at', p_document
        USING ERRCODE = 'check_violation', CONSTRAINT = 'tank_payment_check';
    END IF;
  ELSIF held.stock <> move.usd_minor OR held.strange > 0 OR held.owed <> (CASE WHEN move.on_credit THEN -move.amount_minor ELSE 0 END) THEN
    RAISE EXCEPTION 'document % is not worth its move of the tank', p_document
      USING ERRCODE = 'check_violation', CONSTRAINT = 'tank_document_check';
  END IF;
END;
$$;

CREATE FUNCTION tank_documents_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM tank_document_matches(NEW.id);
  RETURN NULL;
END;
$$;

CREATE FUNCTION tank_moves_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  tank record;
BEGIN
  IF NEW.document_id IS NOT NULL THEN PERFORM tank_document_matches(NEW.document_id); END IF;
  IF NEW.payment_document_id IS NOT NULL THEN PERFORM tank_document_matches(NEW.payment_document_id); END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.payment_document_id IS NOT NULL THEN PERFORM tank_document_matches(OLD.payment_document_id); END IF;
  ELSIF NEW.kind = 'fill' AND NOT EXISTS (SELECT 1 FROM tank_photos WHERE move_id = NEW.id) THEN
    RAISE EXCEPTION 'move of the tank %: a truck is not filled without a photo', NEW.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'tank_moves_photo_check';
  END IF;
  -- One judgement of a tank at a time: the next one reads what this transaction leaves (tank.ts takes the same lock first).
  PERFORM pg_advisory_xact_lock(hashtextextended('tank', NEW.company_id));
  SELECT COALESCE(sum(liters_milli), 0) AS liters, COALESCE(sum(usd_minor), 0) AS usd INTO tank FROM tank_moves WHERE company_id = NEW.company_id AND cancelled_at IS NULL;
  IF tank.liters < 0 OR tank.usd < 0 OR (tank.liters = 0 AND tank.usd <> 0) THEN
    RAISE EXCEPTION 'the tank of company %: % thousandths of a litre worth % cents', NEW.company_id, tank.liters, tank.usd
      USING ERRCODE = 'check_violation', CONSTRAINT = 'tank_moves_not_enough';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER tank_documents_check
  AFTER INSERT OR UPDATE ON documents
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.kind IN ('tank_opening', 'tank_arrival', 'tank_fill', 'tank_measure', 'supplier_payment')) EXECUTE FUNCTION tank_documents_check();

CREATE CONSTRAINT TRIGGER tank_moves_check
  AFTER INSERT OR UPDATE ON tank_moves
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION tank_moves_check();
