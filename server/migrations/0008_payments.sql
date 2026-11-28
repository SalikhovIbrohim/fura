-- Payments of clients and their allocation to loads.
-- See docs/data-model.md, sections 1, 3.2, 4, 5.5 and 7.
--
-- A payment is a form (section 4): its own permanent id and a pointer at its current document of the journal, of kind
-- 'client_payment'. In the journal it credits the debt of the client, never a load. Which load it paid is said by the
-- junction `payment_allocations` (the M:N of section 3.2): one payment closes several loads, one load is paid in
-- several parts. The junction is marking, not money: it changes no balance, only the answer to "which load is unpaid
-- and for how long".
--
-- What the database keeps here, whatever the code above it does:
--   * an allocation joins a payment and a load of one company, one client and one currency (composite foreign keys);
--   * a row is written only between a payment and a load that both stand, and is never updated: it is deleted and
--     written anew. This is the single table of the product where rows are replaced; what was replaced goes to
--     `audit_log`;
--   * the allocations that count (`live_payment_allocations`: the document of the payment is not hidden and the
--     accrual of the load is not hidden) never exceed the settled amount of their payment, and never the amount of
--     their load: checked when a row goes in, and when a payment or a load changes its amount or its document;
--   * all of this under concurrency: every check runs with the rows of the load and of the payment locked.
--
-- THE ORDER OF THE LOCKS, for everything that writes allocations:
--   1. the client (the row of `clients`, FOR NO KEY UPDATE): the server takes it first in every request that may
--      allocate, so everything about the allocations of one client goes one request after another;
--   2. the loads, in the order of their ids (FOR UPDATE);
--   3. the payments, in the order of their ids (FOR UPDATE);
--   4. the rows of the junction.
-- The routes of the loads lock their load and then its trip (FOR SHARE), which fits: a trip is locked by nobody who
-- then waits for a load. `allocate_payment` below follows steps 2 to 4 by itself, and so do the triggers for a row
-- written past it (one load, then one payment). The one place where a load is locked after a payment is the check of
-- a payment that is pointed at a new document (its correction): the server does that with the client locked, so no
-- other request is on its way to those loads.
--
-- Nothing here touches a row that exists: the migration applies to a database that holds trips, loads and documents.

-- ---------------------------------------------------------------------------------------------------------------
-- payments

CREATE TABLE payments (
  -- Made by the client: a request sent twice over a bad connection is stored once.
  id                    uuid PRIMARY KEY,
  company_id            bigint NOT NULL REFERENCES companies (id),
  document_id           uuid NOT NULL,
  doc_kind              text NOT NULL DEFAULT 'client_payment' CONSTRAINT payments_doc_kind_check CHECK (doc_kind = 'client_payment'),
  client_id             bigint NOT NULL,
  -- How the money came (cash, to the account): a mark from the list the admin keeps, not a balance of its own.
  income_type_id        bigint NOT NULL,
  -- What came into the cash desk.
  received_amount_minor bigint NOT NULL CONSTRAINT payments_received_amount_check CHECK (received_amount_minor > 0),
  received_currency     text NOT NULL,
  -- How much of the debt it closed, and in which currency. The same as what came, unless the debt is in another currency.
  settled_amount_minor  bigint NOT NULL CONSTRAINT payments_settled_amount_check CHECK (settled_amount_minor > 0),
  settled_currency      text NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  created_by            bigint,
  CONSTRAINT payments_company_id_key UNIQUE (company_id, id),
  -- What the junction references: an allocation names the client and the settled currency of its payment.
  CONSTRAINT payments_client_currency_key UNIQUE (company_id, id, client_id, settled_currency),
  -- 1:1 with the current document: a document of this company and of this kind. Deferred: the document, the form
  -- and the lines go in in one transaction in any order.
  CONSTRAINT payments_document_key UNIQUE (document_id),
  CONSTRAINT payments_document_fkey FOREIGN KEY (company_id, document_id, doc_kind) REFERENCES documents (company_id, id, kind) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT payments_client_fkey FOREIGN KEY (company_id, client_id) REFERENCES clients (company_id, id),
  CONSTRAINT payments_income_type_fkey FOREIGN KEY (company_id, income_type_id) REFERENCES income_types (company_id, id),
  -- Only currencies the company works with (rule 4 of section 1).
  CONSTRAINT payments_received_currency_fkey FOREIGN KEY (company_id, received_currency) REFERENCES company_currencies (company_id, currency_code),
  CONSTRAINT payments_settled_currency_fkey FOREIGN KEY (company_id, settled_currency) REFERENCES company_currencies (company_id, currency_code),
  CONSTRAINT payments_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  -- One currency: what came is what was settled.
  CONSTRAINT payments_same_currency_check CHECK (received_currency <> settled_currency OR received_amount_minor = settled_amount_minor)
);

-- The payments of a client: its page, and the allocation of what is left of them.
CREATE INDEX payments_client_idx ON payments (company_id, client_id);

-- A payment does not move to another company. Its client may change (unlike the client of a load): a line of a
-- payment in the journal names the client alone, so a correction writes a new document for the right client. The
-- allocations name the client and the currency of the payment: they are removed first (payment_allocations_payment_fkey
-- refuses the change while one is there).
CREATE FUNCTION payments_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.company_id <> OLD.company_id THEN
    RAISE EXCEPTION 'payment %: a payment does not move to another company', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_company_fixed';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER payments_guard
  BEFORE UPDATE ON payments
  FOR EACH ROW EXECUTE FUNCTION payments_guard();

-- The earlier client, income type and amounts of a payment, and every document it has pointed at.
CREATE TRIGGER payments_audit
  AFTER INSERT OR UPDATE OR DELETE ON payments
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');

-- The payments that stand: those whose document is not hidden. A cancelled payment keeps pointing at its hidden
-- document, and that is how it is known as cancelled (as a load is: `live_loads`).
CREATE VIEW live_payments AS
  SELECT p.id, p.company_id, p.document_id, p.doc_kind, p.client_id, p.income_type_id, p.received_amount_minor,
         p.received_currency, p.settled_amount_minor, p.settled_currency, p.created_at, p.created_by
    FROM payments p
    JOIN documents d ON d.company_id = p.company_id AND d.id = p.document_id
   WHERE d.hidden_at IS NULL;

-- ---------------------------------------------------------------------------------------------------------------
-- payment_allocations

-- The junction. The client and the currency are written twice over, so the two composite keys can say: the payment
-- and the load of a row are of one client and one currency. The amount is in that currency.
CREATE TABLE payment_allocations (
  company_id    bigint NOT NULL REFERENCES companies (id),
  payment_id    uuid NOT NULL,
  load_id       uuid NOT NULL,
  client_id     bigint NOT NULL,
  currency_code text NOT NULL,
  amount_minor  bigint NOT NULL CONSTRAINT payment_allocations_amount_check CHECK (amount_minor > 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    bigint,
  CONSTRAINT payment_allocations_pkey PRIMARY KEY (payment_id, load_id),
  CONSTRAINT payment_allocations_payment_fkey FOREIGN KEY (company_id, payment_id, client_id, currency_code)
    REFERENCES payments (company_id, id, client_id, settled_currency),
  CONSTRAINT payment_allocations_load_fkey FOREIGN KEY (company_id, load_id, client_id, currency_code)
    REFERENCES loads (company_id, id, client_id, currency_code),
  CONSTRAINT payment_allocations_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id)
);

-- The sum of the allocations of a load.
CREATE INDEX payment_allocations_load_idx ON payment_allocations (load_id);

-- The allocations that count: both sides stand. A payment or a load that is cancelled takes its allocations out of
-- here by itself, without a change to the rows. The checks below, the age of the debts and the notice of an overdue
-- load all read this view.
CREATE VIEW live_payment_allocations AS
  SELECT a.company_id, a.payment_id, a.load_id, a.client_id, a.currency_code, a.amount_minor, a.created_at, a.created_by
    FROM payment_allocations a
    JOIN payments p ON p.company_id = a.company_id AND p.id = a.payment_id
    JOIN documents pd ON pd.company_id = p.company_id AND pd.id = p.document_id
    JOIN loads l ON l.company_id = a.company_id AND l.id = a.load_id
    JOIN documents ld ON ld.company_id = l.company_id AND ld.id = l.accrual_document_id
   WHERE pd.hidden_at IS NULL AND ld.hidden_at IS NULL;

-- The checks of the sums read what other transactions have committed while this one waited for a lock. That is so
-- under READ COMMITTED, the level the server works at (every statement of a trigger sees what is committed by then).
-- Under a snapshot that is taken once (REPEATABLE READ, SERIALIZABLE) a row committed meanwhile would not be seen, and
-- a load could be closed twice: such a transaction is refused instead.
CREATE FUNCTION payment_allocations_isolation() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'allocations of payments are written under READ COMMITTED, not under %', current_setting('transaction_isolation')
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_allocations_isolation';
  END IF;
END;
$$;

-- A new row: the load is locked, then the payment (the order of the locks at the top of this file), and both must
-- stand. Each row is locked on its own and its document read afterwards: a row that was waited for must be seen with
-- the document its correction has just pointed it at. A payment or a load that is not there is left to the foreign
-- keys, which say which of the two it was.
CREATE FUNCTION payment_allocations_before_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  load_document    uuid;
  payment_document uuid;
BEGIN
  PERFORM payment_allocations_isolation();
  SELECT accrual_document_id INTO load_document FROM loads WHERE company_id = NEW.company_id AND id = NEW.load_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NEW; END IF;
  SELECT document_id INTO payment_document FROM payments WHERE company_id = NEW.company_id AND id = NEW.payment_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF EXISTS (SELECT 1 FROM documents WHERE id IN (load_document, payment_document) AND hidden_at IS NOT NULL) THEN
    RAISE EXCEPTION 'payment % and load %: an allocation is written only while both stand', NEW.payment_id, NEW.load_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_allocations_live_check';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER payment_allocations_before_insert
  BEFORE INSERT ON payment_allocations
  FOR EACH ROW EXECUTE FUNCTION payment_allocations_before_insert();

-- The sums, with the new row counted: the load is not paid beyond its amount, the payment not allocated beyond what
-- it settled. Both rows are locked by the trigger above, so two payments racing for one load are checked one after
-- the other, the second with the row of the first in sight.
CREATE FUNCTION payment_allocations_sums() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  allocated numeric;
  amount    bigint;
BEGIN
  SELECT amount_minor INTO amount FROM loads WHERE company_id = NEW.company_id AND id = NEW.load_id;
  SELECT COALESCE(sum(amount_minor), 0) INTO allocated FROM live_payment_allocations WHERE company_id = NEW.company_id AND load_id = NEW.load_id;
  IF allocated > amount THEN
    RAISE EXCEPTION 'load %: % allocated to a load of %', NEW.load_id, allocated, amount
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_allocations_load_sum';
  END IF;
  SELECT settled_amount_minor INTO amount FROM payments WHERE company_id = NEW.company_id AND id = NEW.payment_id;
  SELECT COALESCE(sum(amount_minor), 0) INTO allocated FROM live_payment_allocations WHERE company_id = NEW.company_id AND payment_id = NEW.payment_id;
  IF allocated > amount THEN
    RAISE EXCEPTION 'payment %: % allocated of a payment that settled %', NEW.payment_id, allocated, amount
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_allocations_payment_sum';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER payment_allocations_sums
  AFTER INSERT ON payment_allocations
  FOR EACH ROW EXECUTE FUNCTION payment_allocations_sums();

-- A row is never changed: an allocation is replaced by deleting it and writing another.
CREATE FUNCTION payment_allocations_no_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'allocation of payment % to load %: a row is never updated, it is deleted and written anew', OLD.payment_id, OLD.load_id
    USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_allocations_no_update';
END;
$$;

CREATE TRIGGER payment_allocations_no_update
  BEFORE UPDATE ON payment_allocations
  FOR EACH ROW EXECUTE FUNCTION payment_allocations_no_update();

-- Rows go one by one, so the history has every one of them.
CREATE TRIGGER payment_allocations_no_truncate
  BEFORE TRUNCATE ON payment_allocations
  FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();

-- The history of the replaced sets: one entry per payment and statement. A statement that deletes rows writes the
-- set it removed (`before`), a statement that inserts rows the set it wrote (`after`); a replacement is the two, one
-- after the other, with the same author and moment. `row_id` is the payment.
CREATE FUNCTION payment_allocations_audit_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO audit_log (company_id, table_name, row_id, user_id, before, after)
  SELECT r.company_id, TG_TABLE_NAME, r.payment_id::text, NULLIF(current_setting('safar.user_id', true), '')::bigint, jsonb_agg(to_jsonb(r) ORDER BY r.load_id), NULL
    FROM removed r
   GROUP BY r.company_id, r.payment_id;
  RETURN NULL;
END;
$$;

CREATE FUNCTION payment_allocations_audit_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO audit_log (company_id, table_name, row_id, user_id, before, after)
  SELECT r.company_id, TG_TABLE_NAME, r.payment_id::text, NULLIF(current_setting('safar.user_id', true), '')::bigint, NULL, jsonb_agg(to_jsonb(r) ORDER BY r.load_id)
    FROM written r
   GROUP BY r.company_id, r.payment_id;
  RETURN NULL;
END;
$$;

CREATE TRIGGER payment_allocations_audit_delete
  AFTER DELETE ON payment_allocations
  REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION payment_allocations_audit_delete();

CREATE TRIGGER payment_allocations_audit_insert
  AFTER INSERT ON payment_allocations
  REFERENCING NEW TABLE AS written
  FOR EACH STATEMENT EXECUTE FUNCTION payment_allocations_audit_insert();

-- ---------------------------------------------------------------------------------------------------------------
-- The other side of the sums: a payment or a load is not made smaller than what is allocated of it. The server first
-- re-allocates, then changes the amount. The UPDATE itself holds the row, so a row of the junction on its way in
-- waits for it and is checked against the new amount.
--
-- A new document is checked as well. A correction hides the document of a payment (or the accrual of a load) and
-- points the row at the new one: from that statement on its allocations count again, on both sides. So the other
-- side is looked at too: every load the payment has a part in (every payment that has a part in the load) is locked,
-- in the order of the ids, and its sum checked. Without it a cancelled payment pointed at a new document would bring
-- its old rows back onto loads that other payments have closed since.

CREATE FUNCTION payments_allocated_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  allocated numeric;
  item      record;
BEGIN
  PERFORM payment_allocations_isolation();
  SELECT COALESCE(sum(amount_minor), 0) INTO allocated FROM live_payment_allocations WHERE company_id = NEW.company_id AND payment_id = NEW.id;
  IF allocated > NEW.settled_amount_minor THEN
    RAISE EXCEPTION 'payment %: % is allocated, it cannot settle %', NEW.id, allocated, NEW.settled_amount_minor
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_allocated_check';
  END IF;
  IF NEW.document_id IS DISTINCT FROM OLD.document_id THEN
    FOR item IN
      SELECT l.id, l.amount_minor FROM loads l
       WHERE l.company_id = NEW.company_id AND l.id IN (SELECT a.load_id FROM payment_allocations a WHERE a.company_id = NEW.company_id AND a.payment_id = NEW.id)
       ORDER BY l.id FOR UPDATE
    LOOP
      SELECT COALESCE(sum(amount_minor), 0) INTO allocated FROM live_payment_allocations WHERE company_id = NEW.company_id AND load_id = item.id;
      IF allocated > item.amount_minor THEN
        RAISE EXCEPTION 'load %: % allocated to a load of %, with payment % standing again', item.id, allocated, item.amount_minor, NEW.id
          USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_allocations_load_sum';
      END IF;
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER payments_allocated_check
  AFTER UPDATE OF settled_amount_minor, document_id ON payments
  FOR EACH ROW EXECUTE FUNCTION payments_allocated_check();

CREATE FUNCTION loads_allocated_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  allocated numeric;
  item      record;
BEGIN
  PERFORM payment_allocations_isolation();
  SELECT COALESCE(sum(amount_minor), 0) INTO allocated FROM live_payment_allocations WHERE company_id = NEW.company_id AND load_id = NEW.id;
  IF allocated > NEW.amount_minor THEN
    RAISE EXCEPTION 'load %: % is allocated to it, its amount cannot be %', NEW.id, allocated, NEW.amount_minor
      USING ERRCODE = 'check_violation', CONSTRAINT = 'loads_allocated_check';
  END IF;
  IF NEW.accrual_document_id IS DISTINCT FROM OLD.accrual_document_id THEN
    FOR item IN
      SELECT p.id, p.settled_amount_minor FROM payments p
       WHERE p.company_id = NEW.company_id AND p.id IN (SELECT a.payment_id FROM payment_allocations a WHERE a.company_id = NEW.company_id AND a.load_id = NEW.id)
       ORDER BY p.id FOR UPDATE
    LOOP
      SELECT COALESCE(sum(amount_minor), 0) INTO allocated FROM live_payment_allocations WHERE company_id = NEW.company_id AND payment_id = item.id;
      IF allocated > item.settled_amount_minor THEN
        RAISE EXCEPTION 'payment %: % allocated of a payment that settled %, with load % standing again', item.id, allocated, item.settled_amount_minor, NEW.id
          USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_allocations_payment_sum';
      END IF;
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER loads_allocated_check
  AFTER UPDATE OF amount_minor, accrual_document_id ON loads
  FOR EACH ROW EXECUTE FUNCTION loads_allocated_check();

-- ---------------------------------------------------------------------------------------------------------------
-- The one writer of the junction

-- Writes allocations of one payment. `p_load_ids` and `p_amounts` go in pairs: the amount of the payment that the
-- load gets, 0 for none. With `p_replace` the payment ends up with exactly the pairs given (every other row of it is
-- removed: the manual redistribution, and with no pairs at all the clearing of a payment); without it only the
-- pairs given are replaced and the rest of its rows stay (the automatic allocation adds to what is there).
--
-- The locks, in the one order of this file: the loads named, by id, then the payment; then the rows are deleted and
-- written. The client and the currency of the rows are those of the payment, so a load of another client or currency
-- is refused by the key of the load (payment_allocations_load_fkey), and the sums by the triggers above.
CREATE FUNCTION allocate_payment(p_company_id bigint, p_payment_id uuid, p_load_ids uuid[], p_amounts bigint[], p_replace boolean DEFAULT true) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  payment record;
  pairs   integer := COALESCE(cardinality(p_load_ids), 0);
  actor   bigint := NULLIF(current_setting('safar.user_id', true), '')::bigint;
BEGIN
  IF pairs <> COALESCE(cardinality(p_amounts), 0)
     OR pairs <> (SELECT count(DISTINCT load_id) FROM unnest(p_load_ids) AS load_id WHERE load_id IS NOT NULL)
     OR EXISTS (SELECT 1 FROM unnest(p_amounts) AS amount WHERE amount IS NULL OR amount < 0) THEN
    RAISE EXCEPTION 'payment %: the loads and the amounts go in pairs, a load once, an amount not below zero', p_payment_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_allocations_pairs_check';
  END IF;
  PERFORM payment_allocations_isolation();
  PERFORM 1 FROM loads WHERE company_id = p_company_id AND id = ANY(p_load_ids) ORDER BY id FOR UPDATE;
  SELECT client_id, settled_currency INTO payment FROM payments WHERE company_id = p_company_id AND id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment % is not a payment of company %', p_payment_id, p_company_id
      USING ERRCODE = 'foreign_key_violation', CONSTRAINT = 'payment_allocations_payment_fkey';
  END IF;
  DELETE FROM payment_allocations
   WHERE company_id = p_company_id AND payment_id = p_payment_id AND (p_replace OR load_id = ANY(p_load_ids));
  INSERT INTO payment_allocations (company_id, payment_id, load_id, client_id, currency_code, amount_minor, created_by)
  SELECT p_company_id, p_payment_id, pair.load_id, payment.client_id, payment.settled_currency, pair.amount, actor
    FROM unnest(p_load_ids, p_amounts) AS pair (load_id, amount)
   WHERE pair.amount > 0
   ORDER BY pair.load_id;
END;
$$;

-- Removes every allocation of a load, whatever payment it came from: before the load changes its currency (the rows
-- name it), and before its amount goes below what is allocated to it (the server then allocates anew). The load is
-- locked; removing a row frees a payment and needs no lock of it.
CREATE FUNCTION release_load_allocations(p_company_id bigint, p_load_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM loads WHERE company_id = p_company_id AND id = p_load_id FOR UPDATE;
  DELETE FROM payment_allocations WHERE company_id = p_company_id AND load_id = p_load_id;
END;
$$;
