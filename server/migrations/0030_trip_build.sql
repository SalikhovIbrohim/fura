-- A trip put together on one form (docs/spec.md, section 28; docs/data-model.md, 5.2, 5.3 and 5.5).
--
-- The owner says at once who drives what, the load, who found it, and the money for the road.
--
--   * loads.dispatcher_id: the dispatcher who found the load. A dispatcher is somebody the company owes, so he is a
--     row of `suppliers`; suppliers.is_dispatcher marks the ones a load brought in, whom a driver is not offered
--     when he writes down who paid for his passage.
--   * payment_requests.load_id: the commission of that dispatcher. It is a record of an intermediary like any other
--     (0017): a debt while it waits, an expense of the trip, with its load, once it is paid.
--   * money_requests.by_owner: money the owner tells a member of the office to hand out. The owner has said it, so it
--     is agreed from the start and waits for the money, not for him.
--
-- What the database keeps: the dispatcher is one of the same company; the commission names a load of its own trip and
-- a dispatcher; a load has one commission that counts at most; neither the load nor who said it ever changes.

ALTER TABLE suppliers ADD COLUMN is_dispatcher boolean NOT NULL DEFAULT false;

ALTER TABLE loads ADD COLUMN dispatcher_id bigint;
ALTER TABLE loads
  ADD CONSTRAINT loads_dispatcher_fkey FOREIGN KEY (company_id, dispatcher_id) REFERENCES suppliers (company_id, id),
  ADD CONSTRAINT loads_dispatcher_check CHECK (dispatcher_id IS NULL OR kind = 'trip');

-- As 0007, with the new column: the view shows a load as the table has it.
CREATE OR REPLACE VIEW live_loads AS
  SELECT l.id, l.company_id, l.kind, l.trip_id, l.client_id, l.from_city_id, l.to_city_id, l.load_date, l.amount_minor,
         l.currency_code, l.accrual_document_id, l.accrual_kind, l.created_at, l.created_by, l.dispatcher_id
    FROM loads l
    JOIN documents d ON d.company_id = l.company_id AND d.id = l.accrual_document_id
   WHERE d.hidden_at IS NULL;

ALTER TABLE payment_requests ADD COLUMN load_id uuid;
ALTER TABLE payment_requests
  ADD CONSTRAINT payment_requests_load_trip_fkey FOREIGN KEY (company_id, load_id, trip_id) REFERENCES loads (company_id, id, trip_id),
  ADD CONSTRAINT payment_requests_load_check CHECK (load_id IS NULL OR supplier_id IS NOT NULL);
CREATE UNIQUE INDEX payment_requests_load_key ON payment_requests (load_id) WHERE load_id IS NOT NULL AND status IN ('pending', 'approved', 'paid');

ALTER TABLE money_requests ADD COLUMN by_owner boolean NOT NULL DEFAULT false;
ALTER TABLE money_requests ADD CONSTRAINT money_requests_by_owner_check CHECK (NOT by_owner OR payment_request_id IS NULL);

-- As 0022, and the load of a commission does not change either.
CREATE OR REPLACE FUNCTION payment_requests_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment request %: nothing is deleted', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_requests_immutable';
  END IF;
  IF NEW.id <> OLD.id OR NEW.company_id <> OLD.company_id OR NEW.driver_id <> OLD.driver_id OR NEW.trip_id <> OLD.trip_id
     OR NEW.truck_id <> OLD.truck_id OR NEW.category_id <> OLD.category_id OR NEW.created_at <> OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.supplier_id IS DISTINCT FROM OLD.supplier_id
     OR NEW.load_id IS DISTINCT FROM OLD.load_id THEN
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

-- As 0022, and what the owner has said himself is agreed from the start.
CREATE OR REPLACE FUNCTION money_requests_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'money request %: nothing is deleted', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'money_requests_immutable';
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- The owner has agreed to the diesel already, or has said himself what is to be handed out: it waits for the
    -- money, not for him.
    IF NEW.status <> 'pending' AND NOT (NEW.status = 'approved' AND (NEW.payment_request_id IS NOT NULL OR NEW.by_owner)) THEN
      RAISE EXCEPTION 'money request %: a new request waits for the owner', NEW.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'money_requests_new_check';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id <> OLD.id OR NEW.company_id <> OLD.company_id OR NEW.driver_id <> OLD.driver_id OR NEW.trip_id <> OLD.trip_id
     OR NEW.payment_request_id IS DISTINCT FROM OLD.payment_request_id OR NEW.country IS DISTINCT FROM OLD.country
     OR NEW.category_id IS DISTINCT FROM OLD.category_id OR NEW.currency_code <> OLD.currency_code OR NEW.amount_minor <> OLD.amount_minor
     OR NEW.note IS DISTINCT FROM OLD.note OR NEW.created_at <> OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.by_owner <> OLD.by_owner THEN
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
