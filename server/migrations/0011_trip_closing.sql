-- Closing a trip and the driver's salary: what the schema still lacked.
-- See docs/data-model.md, sections 4, 5.3 and 7.
--
-- Ticket 11 needs no new table: a trip has had its status, its moments of closing and confirmation and the pointer at
-- the accrual of its salary since migration 0007, the journal has had the kinds of the salary since 0006, and the
-- queue of the mirrors the event 'trip_closed'. Until now nothing wrote that pointer. Now the confirmation of a trip
-- does, and the correction of a salary moves it, so the database is given what it needs to keep the pointer true
-- whatever the code above it does:
--
--   * the accrual a trip points at is the accrual of that very trip (trips_salary_trip). The foreign key of 0007
--     says only "a document of this company, of the kind salary_accrual": without this a trip could show, and the
--     admin could correct, the salary of another trip;
--   * it stands (trips_salary_hidden): a trip does not point at a reversed accrual. A salary corrected to nothing
--     reverses the document and empties the pointer in one transaction, and a pointer left on the reversed document
--     would read as a salary that is accrued;
--   * and the other way round (trips_salary_left): a trip that lets go of its accrual has had it reversed by the
--     time the transaction commits. Otherwise the salary would stay accrued in the journal while the trip says it
--     has none, and the next correction "from zero" would be refused as a second accrual.
--
-- All three are checked when the transaction commits: the accrual, its reversal and the row of the trip are written
-- in any order inside it. Trips that are in the table already have the pointer empty (nothing could fill it), and the
-- triggers look only at rows that change, so the migration has nothing to check and nothing to rewrite.
--
-- And one index: the driver's own list of trips, and the salary of a driver by trip, read `trips` by the driver.
-- Until now the only way from a driver to his trips was the partial index of the trip in transit.

-- ---------------------------------------------------------------------------------------------------------------
-- The pointer at the accrual of the salary

-- At commit, for a trip whose pointer was filled or moved: the document it points at now is of this trip and stands.
-- The row is read again: the pointer may have moved once more since the change that queued this check. A document
-- that is not there, of another company or of another kind is left to the foreign key (trips_salary_document_fkey).
CREATE FUNCTION trips_salary_pointer() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  accrual record;
BEGIN
  SELECT d.id, d.trip_id, d.hidden_at INTO accrual
    FROM trips t
    JOIN documents d ON d.company_id = t.company_id AND d.id = t.salary_document_id
   WHERE t.id = NEW.id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF accrual.trip_id IS DISTINCT FROM NEW.id THEN
    RAISE EXCEPTION 'trip %: document % is not the accrual of its salary, it is about another trip or about none', NEW.id, accrual.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trips_salary_trip';
  END IF;
  IF accrual.hidden_at IS NOT NULL THEN
    RAISE EXCEPTION 'trip %: the accrual of its salary, document %, is reversed', NEW.id, accrual.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trips_salary_hidden';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER trips_salary_pointer
  AFTER INSERT OR UPDATE ON trips
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.salary_document_id IS NOT NULL) EXECUTE FUNCTION trips_salary_pointer();

-- At commit, for a trip that let go of an accrual (the pointer emptied, or moved to the corrected document): the
-- document it pointed at is reversed.
CREATE FUNCTION trips_salary_released() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM documents WHERE company_id = OLD.company_id AND id = OLD.salary_document_id AND hidden_at IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'trip %: it let go of the accrual of its salary, document %, which still stands', OLD.id, OLD.salary_document_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trips_salary_left';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER trips_salary_released
  AFTER UPDATE ON trips
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.salary_document_id IS NOT NULL AND NEW.salary_document_id IS DISTINCT FROM OLD.salary_document_id)
  EXECUTE FUNCTION trips_salary_released();

-- At commit, for an accrual of a salary that was reversed: no trip points at it any more. (The reversal itself is
-- the journal's to allow; this is the half of trips_salary_hidden that a change of the document, not of the trip,
-- would otherwise get past.)
CREATE FUNCTION documents_salary_hidden() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  pointing bigint;
BEGIN
  SELECT id INTO pointing FROM trips WHERE company_id = NEW.company_id AND salary_document_id = NEW.id;
  IF FOUND THEN
    RAISE EXCEPTION 'trip %: the accrual of its salary, document %, is reversed', pointing, NEW.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trips_salary_hidden';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER documents_salary_hidden
  AFTER UPDATE ON documents
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.kind = 'salary_accrual' AND NEW.hidden_at IS NOT NULL AND OLD.hidden_at IS NULL)
  EXECUTE FUNCTION documents_salary_hidden();

-- ---------------------------------------------------------------------------------------------------------------
-- The trips of a driver

CREATE INDEX trips_driver_idx ON trips (company_id, driver_id);
