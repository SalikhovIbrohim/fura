-- Requests for payment: the fuel and the crossing of Kazakhstan (docs/spec.md, section 17; docs/data-model.md, 5.5).
--
-- For some categories the driver does not pay himself: he asks, the owner approves or refuses, transfers the money
-- himself and says "paid". The payment is an expense of the trip paid from the cash desk (an ordinary row of
-- `expenses`, paid_from 'cash', with its fuel details), written the moment the owner says "paid".
--
--   * expense_categories.driver_mode says how a driver enters a category: 'wallet' (he pays from his own money, the
--     first version), 'request' (he asks the owner, this migration) or 'supplier' (a debt to an intermediary: the
--     next migration). Every category that exists stays 'wallet'; the admin switches the ones that go by request.
--   * payment_requests: the request, its decision and the expense that paid it.
--
-- What the database keeps here, whatever the code above it does:
--   * a request names a driver, a trip of that very driver and that trip's own truck, a category and a currency of
--     its company, an amount above zero, litres above zero or none, an odometer of zero or more or none;
--   * the status says what the columns say: decided_at/decided_by from the decision on, the expense exactly when paid;
--   * the status moves forward only: pending -> approved | rejected | cancelled, approved -> paid | rejected;
--   * the driver, the trip, the category and the creation of a request never change, and nothing is deleted.

ALTER TABLE expense_categories ADD COLUMN driver_mode text NOT NULL DEFAULT 'wallet'
  CONSTRAINT expense_categories_driver_mode_check CHECK (driver_mode IN ('wallet', 'request', 'supplier'));

CREATE TABLE payment_requests (
  -- Made by the client: a request sent twice over a bad connection is stored once.
  id            uuid PRIMARY KEY,
  company_id    bigint NOT NULL REFERENCES companies (id),
  driver_id     bigint NOT NULL,
  trip_id       bigint NOT NULL,
  truck_id      bigint NOT NULL,
  category_id   bigint NOT NULL,
  currency_code text NOT NULL,
  amount_minor  bigint NOT NULL CONSTRAINT payment_requests_amount_check CHECK (amount_minor > 0),
  -- Thousandths of a litre and the odometer, for a category with the fuel fields.
  liters_milli  bigint CONSTRAINT payment_requests_liters_check CHECK (liters_milli > 0),
  odometer_km   integer CONSTRAINT payment_requests_odometer_check CHECK (odometer_km >= 0),
  status        text NOT NULL DEFAULT 'pending'
                  CONSTRAINT payment_requests_status_check CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled', 'paid')),
  decided_at    timestamptz,
  decided_by    bigint,
  -- The expense of the cash desk that paid it.
  expense_id    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    bigint,
  CONSTRAINT payment_requests_company_id_key UNIQUE (company_id, id),
  -- The trip of the driver, and the truck of the trip.
  CONSTRAINT payment_requests_trip_driver_fkey FOREIGN KEY (company_id, trip_id, driver_id) REFERENCES trips (company_id, id, driver_id),
  CONSTRAINT payment_requests_trip_truck_fkey FOREIGN KEY (company_id, trip_id, truck_id) REFERENCES trips (company_id, id, truck_id),
  CONSTRAINT payment_requests_category_fkey FOREIGN KEY (company_id, category_id) REFERENCES expense_categories (company_id, id),
  CONSTRAINT payment_requests_currency_fkey FOREIGN KEY (company_id, currency_code) REFERENCES company_currencies (company_id, currency_code),
  CONSTRAINT payment_requests_expense_fkey FOREIGN KEY (company_id, expense_id) REFERENCES expenses (company_id, id),
  CONSTRAINT payment_requests_expense_key UNIQUE (expense_id),
  CONSTRAINT payment_requests_decided_by_fkey FOREIGN KEY (company_id, decided_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT payment_requests_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT payment_requests_decided_check CHECK ((status = 'pending') = (decided_at IS NULL) AND (decided_by IS NULL OR decided_at IS NOT NULL)),
  CONSTRAINT payment_requests_paid_check CHECK ((status = 'paid') = (expense_id IS NOT NULL))
);

-- The requests that wait for the owner, and a driver's own list.
CREATE INDEX payment_requests_status_idx ON payment_requests (company_id, status, created_at);
CREATE INDEX payment_requests_driver_idx ON payment_requests (company_id, driver_id, created_at);

-- Forward only, and what was asked stays what was asked; never deleted.
CREATE FUNCTION payment_requests_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment request %: nothing is deleted', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_requests_immutable';
  END IF;
  IF NEW.id <> OLD.id OR NEW.company_id <> OLD.company_id OR NEW.driver_id <> OLD.driver_id OR NEW.trip_id <> OLD.trip_id
     OR NEW.truck_id <> OLD.truck_id OR NEW.category_id <> OLD.category_id OR NEW.created_at <> OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'payment request %: who asked, on which trip and for what does not change', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_requests_immutable';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected', 'cancelled'))
    OR (OLD.status = 'approved' AND NEW.status IN ('paid', 'rejected'))) THEN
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

CREATE TRIGGER payment_requests_guard
  BEFORE UPDATE OR DELETE ON payment_requests
  FOR EACH ROW EXECUTE FUNCTION payment_requests_guard();

CREATE TRIGGER payment_requests_no_truncate
  BEFORE TRUNCATE ON payment_requests
  FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();

CREATE TRIGGER payment_requests_audit
  AFTER INSERT OR UPDATE OR DELETE ON payment_requests
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');
