-- Money a driver says he received (docs/spec.md, section 19; docs/data-model.md, 5.5).
--
-- Until now the one who hands money to a driver records it and the driver confirms. The owner asked for the other
-- way round as well: the driver writes "I received this much" and names from whom (the owner, or a member of the
-- office who has a cash desk); the one he named confirms or refuses. Nothing is in the journal while the record
-- waits: the confirmation writes an ordinary advance (its issue from the desk of who confirmed, and its
-- confirmation, at once), and from then on it is an advance like any other.
--
-- What the database keeps here, whatever the code above it does:
--   * a record names a driver, a trip of that very driver or none, a currency of its company, an amount above zero,
--     and a desk of its company or none (none is the desk of the owner);
--   * the status says what the columns say: decided_at from the decision on, the advance exactly when confirmed;
--   * the status moves once: pending -> confirmed | rejected | cancelled;
--   * who said it, how much, in what currency, on which trip and from whom never change, and nothing is deleted;
--   * an advance is the advance of one record at most.

CREATE TABLE advance_claims (
  -- Made by the client: a record sent twice over a bad connection is stored once.
  id            uuid PRIMARY KEY,
  company_id    bigint NOT NULL REFERENCES companies (id),
  driver_id     bigint NOT NULL,
  trip_id       bigint,
  -- Who handed the money: a desk of the office; empty is the desk of the owner.
  cash_desk_id  bigint,
  currency_code text NOT NULL,
  amount_minor  bigint NOT NULL CONSTRAINT advance_claims_amount_check CHECK (amount_minor > 0),
  status        text NOT NULL DEFAULT 'pending'
                  CONSTRAINT advance_claims_status_check CHECK (status IN ('pending', 'confirmed', 'rejected', 'cancelled')),
  decided_at    timestamptz,
  decided_by    bigint,
  -- The advance the confirmation wrote.
  advance_id    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    bigint,
  CONSTRAINT advance_claims_company_id_key UNIQUE (company_id, id),
  CONSTRAINT advance_claims_driver_fkey FOREIGN KEY (company_id, driver_id) REFERENCES drivers (company_id, id),
  -- The trip of the driver.
  CONSTRAINT advance_claims_trip_driver_fkey FOREIGN KEY (company_id, trip_id, driver_id) REFERENCES trips (company_id, id, driver_id),
  CONSTRAINT advance_claims_desk_fkey FOREIGN KEY (company_id, cash_desk_id) REFERENCES cash_desks (company_id, id),
  CONSTRAINT advance_claims_currency_fkey FOREIGN KEY (company_id, currency_code) REFERENCES company_currencies (company_id, currency_code),
  CONSTRAINT advance_claims_advance_fkey FOREIGN KEY (company_id, advance_id) REFERENCES advances (company_id, id),
  CONSTRAINT advance_claims_advance_key UNIQUE (advance_id),
  CONSTRAINT advance_claims_decided_by_fkey FOREIGN KEY (company_id, decided_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT advance_claims_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT advance_claims_decided_check CHECK ((status = 'pending') = (decided_at IS NULL) AND (decided_by IS NULL OR decided_at IS NOT NULL)),
  CONSTRAINT advance_claims_confirmed_check CHECK ((status = 'confirmed') = (advance_id IS NOT NULL))
);

-- The records that wait for a decision, and a driver's own list.
CREATE INDEX advance_claims_status_idx ON advance_claims (company_id, status, created_at);
CREATE INDEX advance_claims_driver_idx ON advance_claims (company_id, driver_id, created_at);

-- A record starts pending and undecided; it is decided once, and what was said stays what was said; never deleted.
CREATE FUNCTION advance_claims_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'advance claim %: nothing is deleted', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'advance_claims_immutable';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'advance claim %: a new record waits for a decision', NEW.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'advance_claims_new_check';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id <> OLD.id OR NEW.company_id <> OLD.company_id OR NEW.driver_id <> OLD.driver_id OR NEW.trip_id IS DISTINCT FROM OLD.trip_id
     OR NEW.cash_desk_id IS DISTINCT FROM OLD.cash_desk_id OR NEW.currency_code <> OLD.currency_code OR NEW.amount_minor <> OLD.amount_minor
     OR NEW.created_at <> OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'advance claim %: who received, how much, on which trip and from whom does not change', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'advance_claims_immutable';
  END IF;
  IF OLD.status <> 'pending' AND (to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)) THEN
    RAISE EXCEPTION 'advance claim %: a record that is % stays as it is', OLD.id, OLD.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'advance_claims_status_step';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER advance_claims_guard
  BEFORE INSERT OR UPDATE OR DELETE ON advance_claims
  FOR EACH ROW EXECUTE FUNCTION advance_claims_guard();

CREATE TRIGGER advance_claims_no_truncate
  BEFORE TRUNCATE ON advance_claims
  FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();

CREATE TRIGGER advance_claims_audit
  AFTER INSERT OR UPDATE OR DELETE ON advance_claims
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');
