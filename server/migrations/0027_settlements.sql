-- The settlement with a driver at the end of a trip (docs/spec.md, section 25; docs/data-model.md, 5.4 and 5.5).
--
-- The driver hands over what is left in his wallet, or is paid what he spent of his own. A settlement is one act of
-- that, written by who took the money, and the documents it consists of are ordinary documents of the journal:
--
--   wallet_return       what was put on the table, one document per currency        Dr cash / Cr driver_wallet
--   wallet_setoff       a minus in one currency closed by what is left of another, at the rate of the day, and a rest
--                       worth less than a dollar                                   driver_wallet / driver_wallet, fx_difference
--   wallet_difference   what the owner decided about money that does not add up, one document per currency
--                         short, to the trip      Dr expense ("Недостача"; the trip and its truck) / Cr driver_wallet
--                         short, to the salary    Dr driver_payable / Cr driver_wallet
--                         over, to the trip       Dr driver_wallet / Cr income (the trip and its truck, no load)
--                         over, to the salary     Dr driver_wallet / Cr driver_payable
--
-- What the database keeps here:
--   * a settlement is of a driver and, when it names a trip, of a trip of that driver;
--   * a difference is decided once, and only where one waits;
--   * the documents of a settlement stand while it stands and are reversed with it: one of them alone is not cancelled;
--   * nothing is deleted, and nothing but the decision and the cancellation is ever written over.

ALTER TABLE documents
  DROP CONSTRAINT documents_kind_check,
  ADD CONSTRAINT documents_kind_check CHECK (kind IN (
    'load_accrual', 'client_payment', 'advance_issue', 'advance_confirm', 'exchange',
    'driver_expense', 'wallet_return', 'cash_expense', 'salary_accrual', 'salary_payout',
    'salary_offset', 'revaluation', 'owner_contribution', 'owner_withdrawal',
    'opening_balance', 'diesel_sale', 'coupon_purchase', 'coupon_use', 'coupon_expired',
    'wallet_setoff', 'wallet_difference', 'reversal'));

-- Income without a load: a sale of diesel (0018), and money a driver brought above what he held, left in the trip.
CREATE OR REPLACE FUNCTION entry_lines_income_load() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  doc_kind text;
BEGIN
  SELECT COALESCE(target.kind, d.kind) INTO doc_kind
    FROM documents d
    LEFT JOIN documents target ON target.company_id = d.company_id AND target.id = d.reverses_document_id
   WHERE d.id = NEW.document_id;
  IF (doc_kind IN ('diesel_sale', 'wallet_difference')) <> (NEW.load_id IS NULL) THEN
    RAISE EXCEPTION 'income without a load is written by a sale of diesel and by a settlement, and by nothing else'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'entry_lines_income_load';
  END IF;
  RETURN NEW;
END;
$$;

-- The category of what a driver did not bring back: written by the system, made the first time it is needed.
ALTER TABLE expense_categories
  DROP CONSTRAINT expense_categories_system_code_check,
  ADD CONSTRAINT expense_categories_system_code_check CHECK (system_code IN ('salary', 'other', 'expired_coupons', 'shortage')),
  DROP CONSTRAINT expense_categories_allow_check,
  ADD CONSTRAINT expense_categories_allow_check CHECK (allow_driver OR allow_owner OR COALESCE(system_code IN ('salary', 'expired_coupons', 'shortage'), false));

-- As 0025, and the shortage beside them.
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
  IF COALESCE(category.system_code IN ('salary', 'expired_coupons', 'shortage'), false) THEN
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

-- Money handed to a driver to pay back what he spent of his own: once he says "received", the wallet is closed.
ALTER TABLE advances ADD COLUMN settles boolean NOT NULL DEFAULT false;

CREATE FUNCTION advances_settles_fixed() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'advance %: whether it settles a trip does not change', OLD.id
    USING ERRCODE = 'check_violation', CONSTRAINT = 'advances_settles_fixed';
END;
$$;

CREATE TRIGGER advances_settles_fixed
  BEFORE UPDATE ON advances
  FOR EACH ROW WHEN (NEW.settles <> OLD.settles) EXECUTE FUNCTION advances_settles_fixed();

CREATE TABLE settlements (
  -- Made by the client: a request sent twice over a bad connection is stored once.
  id             uuid PRIMARY KEY,
  company_id     bigint NOT NULL REFERENCES companies (id),
  driver_id      bigint NOT NULL,
  -- The trip he came back from; empty for a driver who has none.
  trip_id        bigint,
  -- The last document of the journal before it. Money handed to him after that is money for the next trip.
  through_seq    bigint NOT NULL,
  -- What was brought did not add up: the owner says where the difference goes.
  needs_decision boolean NOT NULL,
  decision       text CONSTRAINT settlements_decision_check CHECK (decision IN ('trip', 'salary')),
  decided_at     timestamptz,
  decided_by     bigint,
  -- Closed by the driver himself, when he confirmed the money that was paid back to him.
  advance_id     uuid,
  cancelled_at   timestamptz,
  cancelled_by   bigint,
  created_at     timestamptz NOT NULL DEFAULT now(),
  created_by     bigint,
  CONSTRAINT settlements_company_id_key UNIQUE (company_id, id),
  CONSTRAINT settlements_driver_fkey FOREIGN KEY (company_id, driver_id) REFERENCES drivers (company_id, id),
  CONSTRAINT settlements_trip_driver_fkey FOREIGN KEY (company_id, trip_id, driver_id) REFERENCES trips (company_id, id, driver_id),
  CONSTRAINT settlements_advance_fkey FOREIGN KEY (company_id, advance_id) REFERENCES advances (company_id, id),
  CONSTRAINT settlements_decided_by_fkey FOREIGN KEY (company_id, decided_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT settlements_cancelled_by_fkey FOREIGN KEY (company_id, cancelled_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT settlements_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT settlements_decided_check CHECK ((decision IS NULL) = (decided_at IS NULL) AND (decision IS NULL OR needs_decision) AND (decided_by IS NULL OR decided_at IS NOT NULL)),
  CONSTRAINT settlements_advance_check CHECK (advance_id IS NULL OR NOT needs_decision),
  CONSTRAINT settlements_cancelled_check CHECK (cancelled_by IS NULL OR cancelled_at IS NOT NULL)
);

CREATE INDEX settlements_driver_idx ON settlements (company_id, driver_id, through_seq);
-- One difference of a driver waits at a time.
CREATE UNIQUE INDEX settlements_waiting_key ON settlements (company_id, driver_id) WHERE needs_decision AND decision IS NULL AND cancelled_at IS NULL;
CREATE UNIQUE INDEX settlements_advance_key ON settlements (company_id, advance_id) WHERE advance_id IS NOT NULL AND cancelled_at IS NULL;

CREATE TABLE settlement_documents (
  document_id   uuid PRIMARY KEY,
  company_id    bigint NOT NULL REFERENCES companies (id),
  settlement_id uuid NOT NULL,
  doc_kind      text NOT NULL CONSTRAINT settlement_documents_kind_check CHECK (doc_kind IN ('wallet_return', 'wallet_setoff', 'wallet_difference')),
  CONSTRAINT settlement_documents_settlement_fkey FOREIGN KEY (company_id, settlement_id) REFERENCES settlements (company_id, id),
  CONSTRAINT settlement_documents_document_fkey FOREIGN KEY (company_id, document_id, doc_kind) REFERENCES documents (company_id, id, kind)
);

CREATE INDEX settlement_documents_settlement_idx ON settlement_documents (company_id, settlement_id);

CREATE FUNCTION settlements_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'settlement %: nothing is deleted', OLD.id USING ERRCODE = 'check_violation', CONSTRAINT = 'settlements_immutable';
  END IF;
  IF OLD.cancelled_at IS NOT NULL
     OR (NEW.id, NEW.company_id, NEW.driver_id, NEW.through_seq, NEW.needs_decision, NEW.created_at) <> (OLD.id, OLD.company_id, OLD.driver_id, OLD.through_seq, OLD.needs_decision, OLD.created_at)
     OR NEW.trip_id IS DISTINCT FROM OLD.trip_id OR NEW.advance_id IS DISTINCT FROM OLD.advance_id OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR (OLD.decision IS NOT NULL AND (NEW.decision IS DISTINCT FROM OLD.decision OR NEW.decided_at IS DISTINCT FROM OLD.decided_at OR NEW.decided_by IS DISTINCT FROM OLD.decided_by)) THEN
    RAISE EXCEPTION 'settlement %: it is decided once and cancelled once, and nothing else in it changes', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'settlements_immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER settlements_guard
  BEFORE UPDATE OR DELETE ON settlements
  FOR EACH ROW EXECUTE FUNCTION settlements_guard();

CREATE TRIGGER settlements_no_truncate
  BEFORE TRUNCATE ON settlements
  FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();

CREATE TRIGGER settlements_audit
  AFTER INSERT OR UPDATE OR DELETE ON settlements
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');

CREATE FUNCTION settlement_documents_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'document % stays with its settlement', OLD.document_id USING ERRCODE = 'check_violation', CONSTRAINT = 'settlement_documents_immutable';
END;
$$;

CREATE TRIGGER settlement_documents_guard
  BEFORE UPDATE OR DELETE ON settlement_documents
  FOR EACH ROW EXECUTE FUNCTION settlement_documents_guard();

CREATE TRIGGER settlement_documents_no_truncate
  BEFORE TRUNCATE ON settlement_documents
  FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();

-- When the transaction ends, the documents of a settlement stand exactly when it does.
CREATE FUNCTION settlement_whole(settlement uuid) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM settlements s
      JOIN settlement_documents sd ON sd.company_id = s.company_id AND sd.settlement_id = s.id
      JOIN documents d ON d.id = sd.document_id
     WHERE s.id = settlement AND (s.cancelled_at IS NULL) <> (d.hidden_at IS NULL)) THEN
    RAISE EXCEPTION 'settlement %: its documents are cancelled with it and not apart from it', settlement
      USING ERRCODE = 'check_violation', CONSTRAINT = 'settlements_whole';
  END IF;
END;
$$;

CREATE FUNCTION settlements_whole_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM settlement_whole(NEW.id);
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER settlements_whole
  AFTER UPDATE ON settlements
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION settlements_whole_check();

CREATE FUNCTION documents_settlement_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  settlement uuid;
BEGIN
  SELECT settlement_id INTO settlement FROM settlement_documents WHERE document_id = NEW.id;
  IF settlement IS NOT NULL THEN PERFORM settlement_whole(settlement); END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER documents_settlement
  AFTER UPDATE ON documents
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.kind IN ('wallet_return', 'wallet_setoff', 'wallet_difference') AND NEW.hidden_at IS NOT NULL AND OLD.hidden_at IS NULL)
  EXECUTE FUNCTION documents_settlement_check();

-- ---------------------------------------------------------------------------------------------------------------
-- Who is told

ALTER TABLE notifications
  ADD COLUMN settlement_id uuid,
  ADD CONSTRAINT notifications_settlement_fkey FOREIGN KEY (company_id, settlement_id) REFERENCES settlements (company_id, id);

ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN (
  'trip_closed', 'wallet_overdrawn', 'payment_overdue',
  'request_new', 'odometer_check',
  'request_approved', 'request_rejected', 'advance_issued', 'trip_ready', 'trip_confirmed', 'odometer_wrong',
  'money_to_give', 'advance_denied',
  -- To the office: a driver is back with money. To the owners: it did not add up. To the driver: his money was taken; that was cancelled.
  'rest_to_take', 'settlement_difference', 'settlement_taken', 'settlement_cancelled'
));

ALTER TABLE notifications DROP CONSTRAINT notifications_subject_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_subject_check CHECK (
  num_nonnulls(trip_id, document_id, load_id, payment_request_id, money_request_id, coupon_request_id, advance_id, settlement_id) = 1
  AND CASE
    WHEN kind IN ('trip_closed', 'odometer_check', 'trip_ready', 'trip_confirmed', 'odometer_wrong', 'rest_to_take') THEN trip_id IS NOT NULL
    WHEN kind = 'wallet_overdrawn' THEN document_id IS NOT NULL
    WHEN kind = 'payment_overdue' THEN load_id IS NOT NULL
    WHEN kind = 'money_to_give' THEN money_request_id IS NOT NULL
    WHEN kind IN ('advance_issued', 'advance_denied') THEN advance_id IS NOT NULL
    WHEN kind IN ('settlement_difference', 'settlement_taken', 'settlement_cancelled') THEN settlement_id IS NOT NULL
    ELSE payment_request_id IS NOT NULL OR money_request_id IS NOT NULL OR coupon_request_id IS NOT NULL
  END
);

CREATE UNIQUE INDEX notifications_settlement_key ON notifications (company_id, user_id, kind, settlement_id) WHERE settlement_id IS NOT NULL;
