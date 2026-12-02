-- Driver expenses and currency exchanges by the driver.
-- See docs/data-model.md, sections 1, 4, 5.5 and 6, and docs/spec.md, sections 5, 7, 8 and 10.
--
-- A driver records what he spent from his own wallet: the table `expenses` (0006) took an expense paid from a wallet
-- from its first day (paid_from = 'wallet', a document of kind 'driver_expense', the driver named, and since 0007
-- the trip only of that driver), so the expense itself needs no new column. What comes here:
--
--   * fuel_details, 1:1 with expenses: the litres and the odometer of a fuel expense. They hang on the expense, not
--     on its document, so a correction (a new document) leaves them where they are;
--   * exchanges: the form of a driver's exchange of one currency for another inside his wallet, with its own
--     permanent id and a pointer at its current document (kind 'exchange'), as every form has (section 4);
--   * a guard on expenses: who paid does not change. An expense paid from a wallet stays paid from that wallet, by
--     that driver, and an expense of the cash desk stays one of the cash desk: a correction changes what was bought,
--     when and for how much, never whose money it was.
--
-- What the database keeps here, whatever the code above it does:
--   * fuel details belong to one expense of their own company, one row at most, and are written only for an expense
--     whose category asks for the fuel fields (looked at when the row is written: a later change of the setting of
--     the category, or of the category of the expense, leaves the row as history);
--   * an exchange names a driver of its company, a trip only of that driver, two different currencies the company
--     works with and two amounts above zero, and points at a document of the company of kind 'exchange' that no
--     other exchange points at;
--   * the id, the driver and the trip of an exchange do not change, and neither moves to another company;
--   * nothing of the two tables is deleted.
--
-- Nothing here touches a row that exists: the migration applies to a database that holds trips, expenses, advances
-- and documents. The new trigger on expenses speaks only when a row is changed after this migration.

-- ---------------------------------------------------------------------------------------------------------------
-- expenses: who paid stays who paid

CREATE FUNCTION expenses_payer_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.company_id <> OLD.company_id THEN
    RAISE EXCEPTION 'expense %: an expense does not move to another company', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'expenses_company_fixed';
  END IF;
  IF NEW.paid_from <> OLD.paid_from OR NEW.doc_kind <> OLD.doc_kind THEN
    RAISE EXCEPTION 'expense %: paid from the % it stays; a correction does not turn it into an expense of the other', OLD.id, OLD.paid_from
      USING ERRCODE = 'check_violation', CONSTRAINT = 'expenses_paid_from_fixed';
  END IF;
  IF NEW.driver_id IS DISTINCT FROM OLD.driver_id THEN
    RAISE EXCEPTION 'expense %: the driver whose wallet paid does not change', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'expenses_driver_fixed';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER expenses_payer_guard
  BEFORE UPDATE ON expenses
  FOR EACH ROW EXECUTE FUNCTION expenses_payer_guard();

-- The expenses of a driver: his own list, and "expenses by driver" for the owner.
CREATE INDEX expenses_driver_idx ON expenses (company_id, driver_id) WHERE driver_id IS NOT NULL;

-- ---------------------------------------------------------------------------------------------------------------
-- fuel_details

-- The litres and the odometer of a fuel expense. Thousandths of a litre: a pump shows two or three digits.
CREATE TABLE fuel_details (
  -- 1:1 with the expense: the primary key is the expense.
  expense_id   uuid PRIMARY KEY,
  company_id   bigint NOT NULL REFERENCES companies (id),
  liters_milli bigint NOT NULL CONSTRAINT fuel_details_liters_check CHECK (liters_milli > 0),
  odometer_km  integer NOT NULL CONSTRAINT fuel_details_odometer_check CHECK (odometer_km >= 0),
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   bigint,
  -- An expense of this very company (rule 2 of section 1).
  CONSTRAINT fuel_details_expense_fkey FOREIGN KEY (company_id, expense_id) REFERENCES expenses (company_id, id),
  CONSTRAINT fuel_details_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id)
);

-- Written only for an expense whose category asks for the fuel fields, as that category stands at this moment. The
-- expense and the category are held until the transaction ends, so neither changes under the row on its way in. At
-- the insert alone: the litres of an old expense outlive a category whose setting was switched off later, and an
-- expense moved to a category without the fuel fields keeps its row as history. The row stays with its expense, and
-- is never deleted.
CREATE FUNCTION fuel_details_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  asks boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'fuel details of expense %: nothing is deleted', OLD.expense_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fuel_details_immutable';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.expense_id <> OLD.expense_id OR NEW.company_id <> OLD.company_id THEN
      RAISE EXCEPTION 'fuel details of expense %: they stay with their expense', OLD.expense_id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'fuel_details_expense_fixed';
    END IF;
    RETURN NEW;
  END IF;
  SELECT c.has_fuel_fields INTO asks
    FROM expenses e
    JOIN expense_categories c ON c.company_id = e.company_id AND c.id = e.category_id
   WHERE e.company_id = NEW.company_id AND e.id = NEW.expense_id
     FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'expense % is not an expense of company %', NEW.expense_id, NEW.company_id
      USING ERRCODE = 'foreign_key_violation', CONSTRAINT = 'fuel_details_expense_fkey';
  END IF;
  IF NOT asks THEN
    RAISE EXCEPTION 'expense %: its category does not ask for litres and an odometer', NEW.expense_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fuel_details_category_check';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER fuel_details_guard
  BEFORE INSERT OR UPDATE OR DELETE ON fuel_details
  FOR EACH ROW EXECUTE FUNCTION fuel_details_guard();

CREATE TRIGGER fuel_details_no_truncate
  BEFORE TRUNCATE ON fuel_details
  FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();

-- The earlier litres and odometer of a corrected fuel expense.
CREATE TRIGGER fuel_details_audit
  AFTER INSERT OR UPDATE OR DELETE ON fuel_details
  FOR EACH ROW EXECUTE FUNCTION audit_row('expense_id');

-- ---------------------------------------------------------------------------------------------------------------
-- exchanges

-- The form of an exchange: a driver gave one currency and got another, inside his wallet. Its own permanent id and
-- a pointer at its current document; a correction writes a new document and moves the pointer, a cancellation
-- leaves the pointer on the hidden document (section 4).
CREATE TABLE exchanges (
  -- Made by the client: a request sent twice over a bad connection is stored once.
  id                uuid PRIMARY KEY,
  company_id        bigint NOT NULL REFERENCES companies (id),
  -- 1:1 with the current document.
  document_id       uuid NOT NULL,
  doc_kind          text NOT NULL DEFAULT 'exchange' CONSTRAINT exchanges_doc_kind_check CHECK (doc_kind = 'exchange'),
  driver_id         bigint NOT NULL,
  -- The trip the driver was on the road with: its exchange difference is a cost of that trip. A trip of this very driver.
  trip_id           bigint,
  from_currency     text NOT NULL,
  from_amount_minor bigint NOT NULL CONSTRAINT exchanges_from_amount_check CHECK (from_amount_minor > 0),
  to_currency       text NOT NULL,
  to_amount_minor   bigint NOT NULL CONSTRAINT exchanges_to_amount_check CHECK (to_amount_minor > 0),
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        bigint,
  CONSTRAINT exchanges_company_id_key UNIQUE (company_id, id),
  CONSTRAINT exchanges_document_key UNIQUE (document_id),
  -- A document of this company and of this kind. Deferred: the document, the form and the lines go in in one
  -- transaction in any order.
  CONSTRAINT exchanges_document_fkey FOREIGN KEY (company_id, document_id, doc_kind)
    REFERENCES documents (company_id, id, kind) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT exchanges_driver_fkey FOREIGN KEY (company_id, driver_id) REFERENCES drivers (company_id, id),
  -- The trip singly (rule 11), and the pair: an exchange is not tied to a trip of another driver.
  CONSTRAINT exchanges_trip_fkey FOREIGN KEY (company_id, trip_id) REFERENCES trips (company_id, id),
  CONSTRAINT exchanges_trip_driver_fkey FOREIGN KEY (company_id, trip_id, driver_id) REFERENCES trips (company_id, id, driver_id),
  -- Only currencies the company works with (rule 4 of section 1), and two of them.
  CONSTRAINT exchanges_from_currency_fkey FOREIGN KEY (company_id, from_currency) REFERENCES company_currencies (company_id, currency_code),
  CONSTRAINT exchanges_to_currency_fkey FOREIGN KEY (company_id, to_currency) REFERENCES company_currencies (company_id, currency_code),
  CONSTRAINT exchanges_currencies_differ_check CHECK (from_currency <> to_currency),
  CONSTRAINT exchanges_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id)
);

-- The exchanges of a driver: his own list, and his page for the owner.
CREATE INDEX exchanges_driver_idx ON exchanges (company_id, driver_id);
-- The exchanges of a trip, and the check of the keys above when a trip changes its driver.
CREATE INDEX exchanges_trip_idx ON exchanges (company_id, trip_id) WHERE trip_id IS NOT NULL;

-- An exchange stays the exchange of its driver, in the trip he made it in, in its company, under its own id: a
-- correction changes the day, the currencies and the amounts. It is never deleted: a cancelled one stays, pointing at
-- its hidden document.
CREATE FUNCTION exchanges_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'exchange %: exchanges are never deleted, their document is reversed', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'exchanges_immutable';
  END IF;
  -- Its id is permanent (section 4): given another one, the exchange a driver recorded would be gone as surely as
  -- by a DELETE, and its history would name a row that is not there.
  IF NEW.id <> OLD.id THEN
    RAISE EXCEPTION 'exchange %: the id of an exchange does not change', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'exchanges_id_fixed';
  END IF;
  IF NEW.company_id <> OLD.company_id THEN
    RAISE EXCEPTION 'exchange %: an exchange does not move to another company', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'exchanges_company_fixed';
  END IF;
  IF NEW.driver_id <> OLD.driver_id THEN
    RAISE EXCEPTION 'exchange %: the driver whose wallet it is in does not change', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'exchanges_driver_fixed';
  END IF;
  IF NEW.trip_id IS DISTINCT FROM OLD.trip_id THEN
    RAISE EXCEPTION 'exchange %: it stays in the trip it was made in', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'exchanges_trip_fixed';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER exchanges_guard
  BEFORE UPDATE OR DELETE ON exchanges
  FOR EACH ROW EXECUTE FUNCTION exchanges_guard();

CREATE TRIGGER exchanges_no_truncate
  BEFORE TRUNCATE ON exchanges
  FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();

-- The earlier currencies and amounts of an exchange, and every document it has pointed at.
CREATE TRIGGER exchanges_audit
  AFTER INSERT OR UPDATE OR DELETE ON exchanges
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');
