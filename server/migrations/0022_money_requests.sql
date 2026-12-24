-- Money a driver asks for (docs/spec.md, section 20; docs/data-model.md, 5.5).
--
-- The order the owner of the product decided on 23.12.2026: the driver asks, the owner says yes, whoever has the money
-- (the owner, or a member of the office from his desk) hands it out, and the driver says "received". The diesel and
-- the crossing of Kazakhstan are paid by the driver himself from his wallet once the owner has agreed; what his wallet
-- lacks for that becomes a request for money at once, agreed already.
--
--   * money_requests: the request, its decision, and the advance that was handed out for it. From the handing out on
--     it is an ordinary advance: what has become of it (waits, received, cancelled) is read from the advance.
--   * advances.denied_at: the driver's word "I have not received it". It moves no money: the owner and whoever handed
--     it out see it and sort it out. He may still say "received" afterwards.
--   * payment_requests: a request that is paid goes back to "approved" when the expense that paid it is cancelled, and
--     an approved one may be cancelled (by the driver, or by the end of his trip).
--
-- What the database keeps here, whatever the code above it does:
--   * a request names a driver, a trip of that very driver, a currency of its company and an amount above zero; it may
--     name an expense category, a country of the list, and a request for payment of its company that it completes;
--   * the status says what the columns say: decided_at from the decision on, the advance exactly when handed out;
--   * the status moves forward only: pending -> approved | rejected | cancelled | ended,
--     approved -> issued | rejected | cancelled | ended;
--   * who asked, how much and for what never change, and nothing is deleted;
--   * an advance answers one request at most, and it is an advance of the same driver, currency and amount.

CREATE TABLE money_requests (
  -- Made by the client: a request sent twice over a bad connection is stored once.
  id                 uuid PRIMARY KEY,
  company_id         bigint NOT NULL REFERENCES companies (id),
  driver_id          bigint NOT NULL,
  trip_id            bigint NOT NULL,
  -- The diesel or the crossing whose missing money this is; empty on a request of the driver's own.
  payment_request_id uuid,
  country            text CONSTRAINT money_requests_country_check CHECK (country IN ('uz', 'kz', 'ru', 'by', 'cn')),
  category_id        bigint,
  currency_code      text NOT NULL,
  amount_minor       bigint NOT NULL CONSTRAINT money_requests_amount_check CHECK (amount_minor > 0),
  note               text CONSTRAINT money_requests_note_check CHECK (btrim(note) <> '' AND length(note) <= 200),
  status             text NOT NULL DEFAULT 'pending'
                       CONSTRAINT money_requests_status_check CHECK (status IN ('pending', 'approved', 'issued', 'rejected', 'cancelled', 'ended')),
  decided_at         timestamptz,
  decided_by         bigint,
  advance_id         uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  created_by         bigint,
  CONSTRAINT money_requests_company_id_key UNIQUE (company_id, id),
  -- The trip of the driver.
  CONSTRAINT money_requests_trip_driver_fkey FOREIGN KEY (company_id, trip_id, driver_id) REFERENCES trips (company_id, id, driver_id),
  CONSTRAINT money_requests_payment_fkey FOREIGN KEY (company_id, payment_request_id) REFERENCES payment_requests (company_id, id),
  CONSTRAINT money_requests_category_fkey FOREIGN KEY (company_id, category_id) REFERENCES expense_categories (company_id, id),
  CONSTRAINT money_requests_currency_fkey FOREIGN KEY (company_id, currency_code) REFERENCES company_currencies (company_id, currency_code),
  CONSTRAINT money_requests_advance_fkey FOREIGN KEY (company_id, advance_id) REFERENCES advances (company_id, id),
  CONSTRAINT money_requests_advance_key UNIQUE (advance_id),
  CONSTRAINT money_requests_decided_by_fkey FOREIGN KEY (company_id, decided_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT money_requests_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT money_requests_decided_check CHECK ((status = 'pending') = (decided_at IS NULL) AND (decided_by IS NULL OR decided_at IS NOT NULL)),
  CONSTRAINT money_requests_issued_check CHECK ((status = 'issued') = (advance_id IS NOT NULL))
);

-- What waits for a decision or for the handing out, and a driver's own list.
CREATE INDEX money_requests_status_idx ON money_requests (company_id, status, created_at);
CREATE INDEX money_requests_driver_idx ON money_requests (company_id, driver_id, created_at);
CREATE INDEX money_requests_payment_idx ON money_requests (company_id, payment_request_id) WHERE payment_request_id IS NOT NULL;

CREATE FUNCTION money_requests_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'money request %: nothing is deleted', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'money_requests_immutable';
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- The owner has agreed to the diesel already: what is missing for it waits for the money, not for him.
    IF NEW.status <> 'pending' AND NOT (NEW.status = 'approved' AND NEW.payment_request_id IS NOT NULL) THEN
      RAISE EXCEPTION 'money request %: a new request waits for the owner', NEW.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'money_requests_new_check';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id <> OLD.id OR NEW.company_id <> OLD.company_id OR NEW.driver_id <> OLD.driver_id OR NEW.trip_id <> OLD.trip_id
     OR NEW.payment_request_id IS DISTINCT FROM OLD.payment_request_id OR NEW.country IS DISTINCT FROM OLD.country
     OR NEW.category_id IS DISTINCT FROM OLD.category_id OR NEW.currency_code <> OLD.currency_code OR NEW.amount_minor <> OLD.amount_minor
     OR NEW.note IS DISTINCT FROM OLD.note OR NEW.created_at <> OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'money request %: who asked, how much and for what does not change', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'money_requests_immutable';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected', 'cancelled', 'ended'))
    OR (OLD.status = 'approved' AND NEW.status IN ('issued', 'rejected', 'cancelled', 'ended'))) THEN
    RAISE EXCEPTION 'money request %: % does not go to %', OLD.id, OLD.status, NEW.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'money_requests_status_step';
  END IF;
  IF OLD.status NOT IN ('pending', 'approved') AND (to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)) THEN
    RAISE EXCEPTION 'money request %: a request that is % stays as it is', OLD.id, OLD.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'money_requests_immutable';
  END IF;
  IF NEW.advance_id IS NOT NULL AND OLD.advance_id IS NULL THEN
    PERFORM 1 FROM advances
      WHERE company_id = NEW.company_id AND id = NEW.advance_id AND driver_id = NEW.driver_id
        AND currency_code = NEW.currency_code AND amount_minor = NEW.amount_minor;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'money request %: advance % is not the money that was asked for', NEW.id, NEW.advance_id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'money_requests_advance_check';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER money_requests_guard
  BEFORE INSERT OR UPDATE OR DELETE ON money_requests
  FOR EACH ROW EXECUTE FUNCTION money_requests_guard();

CREATE TRIGGER money_requests_no_truncate
  BEFORE TRUNCATE ON money_requests
  FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();

CREATE TRIGGER money_requests_audit
  AFTER INSERT OR UPDATE OR DELETE ON money_requests
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');

ALTER TABLE advances ADD COLUMN denied_at timestamptz;

-- As 0017, and: an approved request may be cancelled; a paid one lets go of its expense once that expense is cancelled.
CREATE OR REPLACE FUNCTION payment_requests_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment request %: nothing is deleted', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_requests_immutable';
  END IF;
  IF NEW.id <> OLD.id OR NEW.company_id <> OLD.company_id OR NEW.driver_id <> OLD.driver_id OR NEW.trip_id <> OLD.trip_id
     OR NEW.truck_id <> OLD.truck_id OR NEW.category_id <> OLD.category_id OR NEW.created_at <> OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.supplier_id IS DISTINCT FROM OLD.supplier_id THEN
    RAISE EXCEPTION 'payment request %: who asked, on which trip and for what does not change', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_requests_immutable';
  END IF;
  IF OLD.status = 'paid' AND NEW.status IN ('approved', 'cancelled') THEN
    PERFORM 1 FROM expenses e JOIN documents d ON d.company_id = e.company_id AND d.id = e.document_id
      WHERE e.company_id = OLD.company_id AND e.id = OLD.expense_id AND d.hidden_at IS NOT NULL;
    IF FOUND AND to_jsonb(NEW) - 'status' - 'expense_id' = to_jsonb(OLD) - 'status' - 'expense_id' THEN
      RETURN NEW;
    END IF;
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected', 'cancelled'))
    OR (OLD.status = 'approved' AND NEW.status IN ('paid', 'rejected', 'cancelled'))) THEN
    RAISE EXCEPTION 'payment request %: % does not go to %', OLD.id, OLD.status, NEW.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_requests_status_step';
  END IF;
  IF OLD.status IN ('rejected', 'cancelled', 'paid') AND (to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)) THEN
    RAISE EXCEPTION 'payment request %: a request that is % stays as it is', OLD.id, OLD.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_requests_immutable';
  END IF;
  RETURN NEW;
END;
$$;
