-- The journal: documents and their entry lines, the expense form, and the queue of the mirrors.
-- See docs/data-model.md, sections 1, 4, 5.4, 5.5, 5.6 and 7.
--
-- Every balance of the product is a sum over `entry_lines`; nothing else keeps money. So the journal defends itself
-- here, in the database, whatever the code above it does:
--   * a document has at least two lines and they sum to zero in US cents (checked at commit);
--   * the two amounts of a line agree: the cents are the amount divided by the rate of the line, within one cent;
--   * a line carries exactly the dimensions its account allows;
--   * nothing is updated, deleted or truncated; a document changes in two ways only: it is hidden, it is replaced;
--   * lines are added only by the transaction that created their document;
--   * a document is hidden by its reversal and by nothing else, in the same statement, and the reversal mirrors it;
--   * no document is dated in a closed period, and a closed period is not opened again.
--
-- All of this holds against anything a role can do with INSERT, UPDATE, DELETE and TRUNCATE. It does not hold against
-- the owner of the tables, who can disable or drop a trigger, or against a superuser, who can also switch every
-- trigger off for a session (session_replication_role): see "Роль приложения в базе" in docs/data-model.md, 5.4.
--
-- `trips` and `loads` come with ticket 6. The columns that will reference them are here with their types and without
-- those foreign keys; until then a CHECK named `<table>_no_trips_yet` keeps them NULL, so nothing is posted against
-- a trip that cannot exist. Ticket 6 drops those CHECKs and adds the keys. The same for `attachments`, which come
-- with ticket 12: `outbox_messages_no_attachments_yet`.

-- ---------------------------------------------------------------------------------------------------------------
-- documents

CREATE TABLE documents (
  -- Made by the client: a request sent twice over a bad connection is stored once.
  id                      uuid PRIMARY KEY,
  company_id              bigint NOT NULL REFERENCES companies (id),
  -- The order of writing.
  seq                     bigint GENERATED ALWAYS AS IDENTITY,
  kind                    text NOT NULL CONSTRAINT documents_kind_check CHECK (kind IN (
                            'load_accrual', 'client_payment', 'advance_issue', 'advance_confirm', 'exchange',
                            'driver_expense', 'wallet_return', 'cash_expense', 'salary_accrual', 'salary_payout',
                            'salary_offset', 'revaluation', 'owner_contribution', 'owner_withdrawal',
                            'opening_balance', 'reversal')),
  -- The day of the operation, picked by a person; the accounts go by it.
  doc_date                date NOT NULL,
  -- The day whose reference rates value the document: doc_date unless said (the trigger fills it in). The two part
  -- when a document of a closed period is corrected: the new document is dated today and keeps the value date of the
  -- one it corrects, and so does every later correction of it, so what a correction leaves as it was is worth what
  -- it was. A reversal carries the value date of its target, with its rates.
  value_date              date NOT NULL,
  -- What the document is about, for the mirror (the topic of the truck) and for the guard of the salary.
  trip_id                 bigint,
  truck_id                bigint,
  -- Filled exactly on documents of kind 'reversal': the document this one cancels.
  reverses_document_id    uuid,
  -- The document with the corrected data, when this one was corrected and not just cancelled.
  replaced_by_document_id uuid,
  -- Set by the trigger of the reversal, to the reversal's created_at and created_by. hidden_by NULL with hidden_at
  -- filled is the system, as everywhere (rule 3 of section 1).
  hidden_at               timestamptz,
  hidden_by               bigint,
  created_at              timestamptz NOT NULL DEFAULT now(),
  created_by              bigint,
  -- The transaction that created the document, and the moment that transaction began: lines are taken only from
  -- it (see entry_lines_before_insert). Both are set by a trigger, whatever the INSERT says. The moment stands
  -- beside the number because numbers start again in a database restored from a dump, and time does not.
  created_txid            xid8 NOT NULL DEFAULT pg_current_xact_id(),
  created_xact_at         timestamptz NOT NULL DEFAULT transaction_timestamp(),
  CONSTRAINT documents_company_id_key UNIQUE (company_id, id),
  -- What the pointers of the forms reference, so a form of one kind cannot point at a document of another.
  CONSTRAINT documents_kind_key UNIQUE (company_id, id, kind),
  CONSTRAINT documents_seq_key UNIQUE (company_id, seq),
  -- Never the rates of a day the operation had not seen yet.
  CONSTRAINT documents_value_date_check CHECK (value_date <= doc_date),
  CONSTRAINT documents_reversal_check CHECK ((kind = 'reversal') = (reverses_document_id IS NOT NULL)),
  CONSTRAINT documents_reverses_self_check CHECK (reverses_document_id <> id),
  -- A document is reversed once.
  CONSTRAINT documents_reverses_key UNIQUE (reverses_document_id),
  -- company_id is NOT NULL, so each pair below is checked whenever its second column is filled (rule 11).
  CONSTRAINT documents_reverses_fkey FOREIGN KEY (company_id, reverses_document_id) REFERENCES documents (company_id, id),
  CONSTRAINT documents_replaced_by_fkey FOREIGN KEY (company_id, replaced_by_document_id) REFERENCES documents (company_id, id),
  CONSTRAINT documents_replaced_self_check CHECK (replaced_by_document_id <> id),
  -- Only a hidden document is a replaced one.
  CONSTRAINT documents_replaced_hidden_check CHECK (replaced_by_document_id IS NULL OR hidden_at IS NOT NULL),
  CONSTRAINT documents_hidden_check CHECK (hidden_by IS NULL OR hidden_at IS NOT NULL),
  CONSTRAINT documents_truck_fkey FOREIGN KEY (company_id, truck_id) REFERENCES trucks (company_id, id),
  CONSTRAINT documents_trip_truck_check CHECK (trip_id IS NULL OR truck_id IS NOT NULL),
  CONSTRAINT documents_no_trips_yet CHECK (trip_id IS NULL),
  CONSTRAINT documents_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT documents_hidden_by_fkey FOREIGN KEY (company_id, hidden_by) REFERENCES memberships (company_id, user_id)
);

-- A document replaces at most one other.
CREATE UNIQUE INDEX documents_replaced_by_key ON documents (replaced_by_document_id) WHERE replaced_by_document_id IS NOT NULL;
-- The profit of a truck over a period, the list of the cash desk.
CREATE INDEX documents_doc_date_idx ON documents (company_id, doc_date);
-- One live accrual of the salary per trip: a double tap on "confirm" does not accrue twice (section 4).
CREATE UNIQUE INDEX documents_salary_trip_key ON documents (company_id, trip_id) WHERE kind = 'salary_accrual' AND hidden_at IS NULL;

-- A new document: stamped with its transaction, never born hidden or replaced, never dated in a closed period.
--
-- The row of the settings is locked FOR SHARE until the transaction ends: closing a period (an UPDATE of that row)
-- waits for every document on its way in, and a document on its way in waits for the closing and then sees the new
-- date. Without the lock a document could slip into a period while it is being closed.
CREATE FUNCTION documents_before_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  closed date;
BEGIN
  NEW.created_txid := pg_current_xact_id();
  NEW.created_xact_at := transaction_timestamp();
  IF NEW.value_date IS NULL THEN NEW.value_date := NEW.doc_date; END IF;
  IF NEW.hidden_at IS NOT NULL OR NEW.hidden_by IS NOT NULL OR NEW.replaced_by_document_id IS NOT NULL THEN
    RAISE EXCEPTION 'document %: a new document is neither hidden nor replaced', NEW.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'documents_new_check';
  END IF;
  SELECT closed_through INTO closed FROM company_settings WHERE company_id = NEW.company_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'company % has no settings: its documents cannot be dated', NEW.company_id
      USING ERRCODE = 'foreign_key_violation', CONSTRAINT = 'documents_settings_fkey';
  END IF;
  IF closed IS NOT NULL AND NEW.doc_date <= closed THEN
    RAISE EXCEPTION 'document %: % is in a closed period (closed through %)', NEW.id, NEW.doc_date, closed
      USING ERRCODE = 'check_violation', CONSTRAINT = 'documents_period_closed';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER documents_before_insert
  BEFORE INSERT ON documents
  FOR EACH ROW EXECUTE FUNCTION documents_before_insert();

-- A reversal hides its target, in the statement that inserts it: "hidden" and "reversed" are one fact.
--
-- The target is read and locked here and refused here when it cannot be reversed: it is not a document of this
-- company, it is itself a reversal or a revaluation (a revaluation is corrected by the next one), or it is hidden
-- already. The reversal of a document of an open period carries that document's date, so the two cancel out over
-- any period; only the reversal of a document of a closed period is dated later (documents_before_insert has
-- already refused a date inside the closed period).
CREATE FUNCTION documents_reversal() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target documents%ROWTYPE;
  closed date;
BEGIN
  SELECT * INTO target FROM documents WHERE company_id = NEW.company_id AND id = NEW.reverses_document_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'document % is not a document of company %', NEW.reverses_document_id, NEW.company_id
      USING ERRCODE = 'foreign_key_violation', CONSTRAINT = 'documents_reverses_fkey';
  END IF;
  IF target.kind IN ('reversal', 'revaluation') THEN
    RAISE EXCEPTION 'document % is a %: it cannot be reversed', target.id, target.kind
      USING ERRCODE = 'check_violation', CONSTRAINT = 'documents_reversal_target';
  END IF;
  IF target.hidden_at IS NOT NULL THEN
    RAISE EXCEPTION 'document % is hidden already', target.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'documents_reversal_once';
  END IF;
  SELECT closed_through INTO closed FROM company_settings WHERE company_id = NEW.company_id;
  IF NEW.doc_date <> target.doc_date AND (closed IS NULL OR target.doc_date > closed) THEN
    RAISE EXCEPTION 'the reversal of document % must carry its date, %: that period is open', target.id, target.doc_date
      USING ERRCODE = 'check_violation', CONSTRAINT = 'documents_reversal_date';
  END IF;
  UPDATE documents SET hidden_at = NEW.created_at, hidden_by = NEW.created_by WHERE id = target.id;
  RETURN NULL;
END;
$$;

-- AFTER, not BEFORE: it runs only for a row that was really inserted.
CREATE TRIGGER documents_reversal
  AFTER INSERT ON documents
  FOR EACH ROW WHEN (NEW.kind = 'reversal') EXECUTE FUNCTION documents_reversal();

-- A document is never deleted and never changed, with two exceptions: hidden_at and hidden_by go from empty to
-- filled, once and together, and replaced_by_document_id goes from empty to filled, once (and names a later
-- document).
CREATE FUNCTION documents_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  free CONSTANT text[] := ARRAY['hidden_at', 'hidden_by', 'replaced_by_document_id'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'document %: documents are never deleted, they are reversed', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'documents_immutable';
  END IF;
  IF (to_jsonb(NEW) - free) IS DISTINCT FROM (to_jsonb(OLD) - free) THEN
    RAISE EXCEPTION 'document %: a document is never changed, it is reversed and written anew', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'documents_immutable';
  END IF;
  IF OLD.hidden_at IS NOT NULL AND (NEW.hidden_at IS DISTINCT FROM OLD.hidden_at OR NEW.hidden_by IS DISTINCT FROM OLD.hidden_by) THEN
    RAISE EXCEPTION 'document %: a hidden document stays hidden, by whom and when it was', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'documents_immutable';
  END IF;
  IF OLD.replaced_by_document_id IS NOT NULL AND NEW.replaced_by_document_id IS DISTINCT FROM OLD.replaced_by_document_id THEN
    RAISE EXCEPTION 'document %: a replaced document stays replaced by the same document', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'documents_immutable';
  END IF;
  -- Replaced by a later document of the same company that is not a reversal: the versions of a form are a chain
  -- that runs forward and never comes round.
  IF NEW.replaced_by_document_id IS NOT NULL AND OLD.replaced_by_document_id IS NULL THEN
    PERFORM 1 FROM documents r
      WHERE r.company_id = NEW.company_id AND r.id = NEW.replaced_by_document_id AND r.seq > OLD.seq AND r.kind <> 'reversal';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'document % cannot be replaced by %: not a later document of the company, or a reversal', OLD.id, NEW.replaced_by_document_id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'documents_replaced_by_check';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER documents_immutable
  BEFORE UPDATE OR DELETE ON documents
  FOR EACH ROW EXECUTE FUNCTION documents_immutable();

CREATE FUNCTION journal_no_truncate() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is never truncated', TG_TABLE_NAME
    USING ERRCODE = 'check_violation', CONSTRAINT = TG_TABLE_NAME || '_immutable';
END;
$$;

CREATE TRIGGER documents_no_truncate
  BEFORE TRUNCATE ON documents
  FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();

-- At commit: a hidden document has its reversal, and the two say the same about who hid it and when. So hidden_at
-- cannot be set by hand: an UPDATE that hides a document without reversing it does not survive its transaction.
CREATE FUNCTION documents_hidden_has_reversal() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  doc record;
BEGIN
  -- The row as it is now, at commit, not as the statement left it.
  SELECT company_id, hidden_at, hidden_by INTO doc FROM documents WHERE id = NEW.id;
  IF doc.hidden_at IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM documents r
        WHERE r.company_id = doc.company_id AND r.reverses_document_id = NEW.id
          AND r.created_at = doc.hidden_at AND r.created_by IS NOT DISTINCT FROM doc.hidden_by) THEN
    RAISE EXCEPTION 'document % is hidden without a reversal of the same author and moment', NEW.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'documents_hidden_reversal';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER documents_hidden_has_reversal
  AFTER UPDATE ON documents
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.hidden_at IS NOT NULL) EXECUTE FUNCTION documents_hidden_has_reversal();

-- A closed period stays closed: `closed_through` moves forward only. Otherwise the check of the date above would be
-- worth one UPDATE: open the period, write into it, close it again, and a report of a closed month has changed.
CREATE FUNCTION company_settings_closed_forward() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.closed_through IS NOT NULL AND (NEW.closed_through IS NULL OR NEW.closed_through < OLD.closed_through) THEN
    RAISE EXCEPTION 'company %: the periods are closed through %, and a closed period is not opened again', OLD.company_id, OLD.closed_through
      USING ERRCODE = 'check_violation', CONSTRAINT = 'company_settings_closed_forward';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER company_settings_closed_forward
  BEFORE UPDATE ON company_settings
  FOR EACH ROW EXECUTE FUNCTION company_settings_closed_forward();

-- ---------------------------------------------------------------------------------------------------------------
-- entry_lines

CREATE TABLE entry_lines (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id    bigint NOT NULL REFERENCES companies (id),
  document_id   uuid NOT NULL,
  account       text NOT NULL CONSTRAINT entry_lines_account_check CHECK (account IN (
                  'cash', 'advance_pending', 'driver_wallet', 'client_receivable', 'driver_payable', 'income',
                  'expense', 'fx_difference', 'owner_equity')),
  currency_code text NOT NULL,
  -- Signed, in minor units of the currency: a debit is plus, a credit is minus.
  amount_minor  bigint NOT NULL,
  -- The rate of the line: units of the currency per US dollar; 1 for the dollar.
  units_per_usd numeric(20, 8) NOT NULL CONSTRAINT entry_lines_rate_check CHECK (units_per_usd > 0),
  -- The same amount in US cents, signed.
  usd_minor     bigint NOT NULL CONSTRAINT entry_lines_usd_nonzero_check CHECK (usd_minor <> 0),
  -- The dimensions. Which of them an account requires, allows and forbids: entry_lines_dimensions_check.
  driver_id     bigint,
  client_id     bigint,
  trip_id       bigint,
  truck_id      bigint,
  load_id       uuid,
  category_id   bigint,
  -- Copied from the document by the trigger: a line has no author or moment of its own.
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    bigint,
  CONSTRAINT entry_lines_document_fkey FOREIGN KEY (company_id, document_id) REFERENCES documents (company_id, id),
  -- Only a currency the company works with (rule 4 of section 1).
  CONSTRAINT entry_lines_currency_fkey FOREIGN KEY (company_id, currency_code) REFERENCES company_currencies (company_id, currency_code),
  -- Each dimension with its own key, as a pair with company_id (NOT NULL, so checked whenever the dimension is filled).
  CONSTRAINT entry_lines_driver_fkey FOREIGN KEY (company_id, driver_id) REFERENCES drivers (company_id, id),
  CONSTRAINT entry_lines_client_fkey FOREIGN KEY (company_id, client_id) REFERENCES clients (company_id, id),
  CONSTRAINT entry_lines_truck_fkey FOREIGN KEY (company_id, truck_id) REFERENCES trucks (company_id, id),
  CONSTRAINT entry_lines_category_fkey FOREIGN KEY (company_id, category_id) REFERENCES expense_categories (company_id, id),
  CONSTRAINT entry_lines_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT entry_lines_no_trips_yet CHECK (trip_id IS NULL AND load_id IS NULL),
  -- A dollar line is worth itself.
  CONSTRAINT entry_lines_usd_line_check CHECK (currency_code <> 'USD' OR (units_per_usd = 1 AND usd_minor = amount_minor)),
  -- The salary to pay is always in dollars.
  CONSTRAINT entry_lines_payable_usd_check CHECK (account <> 'driver_payable' OR currency_code = 'USD'),
  -- The table of accounts of section 5.4: the required dimensions are there, the optional ones may be, the rest are
  -- empty. A trip never comes without its truck, a load of an expense never without its trip.
  CONSTRAINT entry_lines_dimensions_check CHECK (CASE account
    WHEN 'cash'              THEN num_nonnulls(driver_id, client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'owner_equity'      THEN num_nonnulls(driver_id, client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'advance_pending'   THEN driver_id IS NOT NULL AND num_nonnulls(client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'driver_wallet'     THEN driver_id IS NOT NULL AND num_nonnulls(client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'client_receivable' THEN client_id IS NOT NULL AND num_nonnulls(driver_id, trip_id, truck_id, category_id) = 0
    WHEN 'driver_payable'    THEN driver_id IS NOT NULL AND num_nonnulls(client_id, truck_id, load_id, category_id) = 0
    WHEN 'income'            THEN num_nonnulls(load_id, trip_id, truck_id) = 3 AND num_nonnulls(driver_id, client_id, category_id) = 0
    WHEN 'expense'           THEN category_id IS NOT NULL AND client_id IS NULL
                                  AND (trip_id IS NULL OR truck_id IS NOT NULL) AND (load_id IS NULL OR trip_id IS NOT NULL)
    WHEN 'fx_difference'     THEN num_nonnulls(driver_id, client_id, load_id, category_id) = 0
                                  AND (trip_id IS NULL) = (truck_id IS NULL)
    ELSE false
  END)
);

-- The balance check of every write, the screen of a document.
CREATE INDEX entry_lines_document_idx ON entry_lines (document_id);
-- The balance of the cash desk.
CREATE INDEX entry_lines_account_idx ON entry_lines (company_id, account, currency_code);
-- The wallet and the salary of a driver.
CREATE INDEX entry_lines_driver_idx ON entry_lines (company_id, driver_id, account, currency_code);
-- The debt of a client.
CREATE INDEX entry_lines_client_idx ON entry_lines (company_id, client_id);
-- The profit of a trip.
CREATE INDEX entry_lines_trip_idx ON entry_lines (company_id, trip_id);
-- The profit of a truck over a period (with documents_doc_date_idx).
CREATE INDEX entry_lines_truck_idx ON entry_lines (company_id, truck_id);
-- Expenses by category.
CREATE INDEX entry_lines_category_idx ON entry_lines (company_id, category_id);

-- A line goes into a document of its own company that this very transaction has created, and takes the author and
-- the moment of that document. A document somebody else can already see takes no more lines, ever.
CREATE FUNCTION entry_lines_before_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  doc record;
BEGIN
  SELECT company_id, kind, hidden_at, created_at, created_by, created_txid, created_xact_at INTO doc FROM documents WHERE id = NEW.document_id;
  IF NOT FOUND OR doc.company_id IS DISTINCT FROM NEW.company_id THEN
    RAISE EXCEPTION 'document % is not a document of company %', NEW.document_id, NEW.company_id
      USING ERRCODE = 'foreign_key_violation', CONSTRAINT = 'entry_lines_document_fkey';
  END IF;
  IF doc.created_txid <> pg_current_xact_id() OR doc.created_xact_at <> transaction_timestamp() THEN
    RAISE EXCEPTION 'document % was created by another transaction: it takes no more lines', NEW.document_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'entry_lines_document_open';
  END IF;
  -- Not even from its own transaction once it is reversed: the reversal has copied its lines, and is compared with
  -- them when its own lines go in, not when the lines of its target do. Without this a transaction could write a
  -- document and its reversal, have both checked (SET CONSTRAINTS ALL IMMEDIATE), and then add to the document
  -- alone: a hidden document that its reversal no longer cancels.
  IF doc.hidden_at IS NOT NULL THEN
    RAISE EXCEPTION 'document % is reversed: it takes no more lines', NEW.document_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'entry_lines_document_hidden';
  END IF;
  -- The load stands in a line of a client's debt only where the load is accrued, and in the reversal of that accrual,
  -- which copies it line for line (documents_reversal_mirror sees that it copies nothing else); payments and
  -- revaluations name the client alone (which load is paid is kept by payment_allocations, and may change).
  IF NEW.account = 'client_receivable' AND NEW.load_id IS NOT NULL AND doc.kind NOT IN ('load_accrual', 'opening_balance', 'reversal') THEN
    RAISE EXCEPTION 'a line of a client''s debt names a load only in the accrual of that load, not in a %', doc.kind
      USING ERRCODE = 'check_violation', CONSTRAINT = 'entry_lines_load_accrual_check';
  END IF;
  NEW.created_at := doc.created_at;
  NEW.created_by := doc.created_by;
  RETURN NEW;
END;
$$;

CREATE TRIGGER entry_lines_before_insert
  BEFORE INSERT ON entry_lines
  FOR EACH ROW EXECUTE FUNCTION entry_lines_before_insert();

CREATE FUNCTION entry_lines_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'line % of document %: lines of the journal are never changed or deleted', OLD.id, OLD.document_id
    USING ERRCODE = 'check_violation', CONSTRAINT = 'entry_lines_immutable';
END;
$$;

CREATE TRIGGER entry_lines_immutable
  BEFORE UPDATE OR DELETE ON entry_lines
  FOR EACH ROW EXECUTE FUNCTION entry_lines_immutable();

CREATE TRIGGER entry_lines_no_truncate
  BEFORE TRUNCATE ON entry_lines
  FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();

-- What a document must be when its transaction commits.
--
--   * At least two lines, and they sum to zero in US cents.
--   * amount_minor = 0 only in a revaluation: such a line carries a correction in cents alone.
--   * A line that is not in dollars and has an amount: its cents are the amount divided by the rate, within one cent
--     (cents * rate * 10^exponent = amount * 100, give or take rate * 10^exponent). The balancing line of a document
--     is the remainder and not a division, so "exactly" would be too much to ask; a cent is all the slack there is.
--   * A reversal is its target with the signs turned: the same accounts, currencies, rates and dimensions, line for
--     line, and the same trip, truck and value date on the document. So a hidden document and its reversal sum to
--     zero in every account and every dimension, and no sum over the journal needs a filter.
CREATE FUNCTION journal_assert_document(p_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  doc    documents%ROWTYPE;
  target documents%ROWTYPE;
  n      bigint;
  total  numeric;
BEGIN
  SELECT * INTO doc FROM documents WHERE id = p_id;
  SELECT count(*), COALESCE(sum(usd_minor), 0) INTO n, total FROM entry_lines WHERE document_id = p_id;
  IF n < 2 THEN
    RAISE EXCEPTION 'document % has % line(s): a document has at least two', p_id, n
      USING ERRCODE = 'check_violation', CONSTRAINT = 'documents_lines_check';
  END IF;
  IF total <> 0 THEN
    RAISE EXCEPTION 'document % does not balance: its lines sum to % US cents', p_id, total
      USING ERRCODE = 'check_violation', CONSTRAINT = 'documents_balance_check';
  END IF;
  IF doc.kind <> 'revaluation' AND EXISTS (SELECT 1 FROM entry_lines WHERE document_id = p_id AND amount_minor = 0) THEN
    RAISE EXCEPTION 'document % has a line without an amount: only a revaluation may', p_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'entry_lines_zero_amount_check';
  END IF;
  IF EXISTS (
       SELECT 1
         FROM entry_lines l JOIN currencies c ON c.code = l.currency_code
        WHERE l.document_id = p_id AND l.currency_code <> 'USD' AND l.amount_minor <> 0
          AND abs(l.usd_minor * l.units_per_usd * power(10::numeric, c.minor_exponent) - l.amount_minor::numeric * 100)
              > l.units_per_usd * power(10::numeric, c.minor_exponent)) THEN
    RAISE EXCEPTION 'document % has a line whose US cents are not its amount at its rate, within one cent', p_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'entry_lines_usd_check';
  END IF;
  IF doc.kind = 'reversal' THEN
    SELECT * INTO target FROM documents WHERE id = doc.reverses_document_id;
    IF doc.trip_id IS DISTINCT FROM target.trip_id OR doc.truck_id IS DISTINCT FROM target.truck_id
       OR doc.value_date IS DISTINCT FROM target.value_date OR EXISTS (
         (SELECT account, currency_code, -amount_minor, units_per_usd, -usd_minor, driver_id, client_id, trip_id, truck_id, load_id, category_id
            FROM entry_lines WHERE document_id = target.id
          EXCEPT ALL
          SELECT account, currency_code, amount_minor, units_per_usd, usd_minor, driver_id, client_id, trip_id, truck_id, load_id, category_id
            FROM entry_lines WHERE document_id = doc.id)
         UNION ALL
         (SELECT account, currency_code, amount_minor, units_per_usd, usd_minor, driver_id, client_id, trip_id, truck_id, load_id, category_id
            FROM entry_lines WHERE document_id = doc.id
          EXCEPT ALL
          SELECT account, currency_code, -amount_minor, units_per_usd, -usd_minor, driver_id, client_id, trip_id, truck_id, load_id, category_id
            FROM entry_lines WHERE document_id = target.id)) THEN
      RAISE EXCEPTION 'reversal % is not document % with the signs turned', doc.id, target.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'documents_reversal_mirror';
    END IF;
  END IF;
END;
$$;

CREATE FUNCTION documents_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM journal_assert_document(NEW.id);
  RETURN NULL;
END;
$$;

CREATE FUNCTION entry_lines_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM journal_assert_document(NEW.document_id);
  RETURN NULL;
END;
$$;

-- On both tables: a document without a single line is caught by the first, a line by the second.
CREATE CONSTRAINT TRIGGER documents_check
  AFTER INSERT ON documents
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION documents_check();

CREATE CONSTRAINT TRIGGER entry_lines_check
  AFTER INSERT ON entry_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION entry_lines_check();

-- ---------------------------------------------------------------------------------------------------------------
-- expenses

-- The form of an expense: its own permanent id and a pointer at its current document. A correction writes a new
-- document and moves the pointer; a cancellation leaves the pointer on the hidden document (section 4).
CREATE TABLE expenses (
  id                    uuid PRIMARY KEY,
  company_id            bigint NOT NULL REFERENCES companies (id),
  document_id           uuid NOT NULL,
  doc_kind              text NOT NULL CONSTRAINT expenses_doc_kind_check CHECK (doc_kind IN ('driver_expense', 'cash_expense')),
  -- A leaf of the tree of categories: see expenses_category_leaf.
  category_id           bigint NOT NULL,
  paid_from             text NOT NULL CONSTRAINT expenses_paid_from_check CHECK (paid_from IN ('wallet', 'cash')),
  -- Whose wallet paid.
  driver_id             bigint,
  scope                 text NOT NULL CONSTRAINT expenses_scope_check CHECK (scope IN ('trip', 'truck', 'company')),
  trip_id               bigint,
  truck_id              bigint,
  -- The load a dispatcher's commission belongs to.
  load_id               uuid,
  amount_minor          bigint NOT NULL CONSTRAINT expenses_amount_check CHECK (amount_minor > 0),
  currency_code         text NOT NULL,
  proof_status          text NOT NULL DEFAULT 'not_required' CONSTRAINT expenses_proof_status_check CHECK (proof_status IN ('not_required', 'waiting', 'received')),
  -- The message of the bot the proof is awaited in answer to.
  bot_prompt_message_id bigint,
  created_at            timestamptz NOT NULL DEFAULT now(),
  created_by            bigint,
  CONSTRAINT expenses_company_id_key UNIQUE (company_id, id),
  -- 1:1 with the current document.
  CONSTRAINT expenses_document_key UNIQUE (document_id),
  -- A document of this company and of this kind. Deferred: the document, the form and the lines go in in one
  -- transaction in any order.
  CONSTRAINT expenses_document_fkey FOREIGN KEY (company_id, document_id, doc_kind) REFERENCES documents (company_id, id, kind) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT expenses_category_fkey FOREIGN KEY (company_id, category_id) REFERENCES expense_categories (company_id, id),
  CONSTRAINT expenses_driver_fkey FOREIGN KEY (company_id, driver_id) REFERENCES drivers (company_id, id),
  CONSTRAINT expenses_truck_fkey FOREIGN KEY (company_id, truck_id) REFERENCES trucks (company_id, id),
  CONSTRAINT expenses_currency_fkey FOREIGN KEY (company_id, currency_code) REFERENCES company_currencies (company_id, currency_code),
  CONSTRAINT expenses_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  -- Paid from a wallet: a driver's expense, and the driver is named. Paid from the cash desk: no driver.
  CONSTRAINT expenses_paid_from_kind_check CHECK ((paid_from = 'wallet') = (doc_kind = 'driver_expense')),
  CONSTRAINT expenses_driver_check CHECK ((paid_from = 'wallet') = (driver_id IS NOT NULL)),
  -- trip: both; truck: the truck alone; company: neither.
  CONSTRAINT expenses_scope_dimensions_check CHECK (CASE scope
    WHEN 'trip'    THEN trip_id IS NOT NULL AND truck_id IS NOT NULL
    WHEN 'truck'   THEN trip_id IS NULL AND truck_id IS NOT NULL
    WHEN 'company' THEN trip_id IS NULL AND truck_id IS NULL
    ELSE false
  END),
  CONSTRAINT expenses_load_trip_check CHECK (load_id IS NULL OR trip_id IS NOT NULL),
  CONSTRAINT expenses_no_trips_yet CHECK (trip_id IS NULL AND load_id IS NULL)
);

-- A new expense, and an expense moved to another category, goes to a leaf that is in use: a subcategory, or a
-- category without subcategories in use. Never to the salary: the system alone writes that one, as a document
-- without a form. An expense that keeps its category is not looked at again, so old expenses outlive a category
-- that was switched off or given subcategories later (they show as "without subcategory").
CREATE FUNCTION expenses_category_leaf() RETURNS trigger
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
  IF category.system_code IS NOT DISTINCT FROM 'salary' THEN
    RAISE EXCEPTION 'expense category % is the salary: nobody enters an expense of it', NEW.category_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'expenses_category_salary';
  END IF;
  IF EXISTS (SELECT 1 FROM expense_categories WHERE company_id = NEW.company_id AND parent_id = NEW.category_id AND is_active) THEN
    RAISE EXCEPTION 'expense category % has subcategories in use: an expense goes to one of them', NEW.category_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'expenses_category_leaf';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER expenses_category_leaf
  BEFORE INSERT OR UPDATE OF category_id ON expenses
  FOR EACH ROW EXECUTE FUNCTION expenses_category_leaf();

-- The earlier values of what a correction changes (the category, the amount, the truck) are kept by the history.
CREATE TRIGGER expenses_audit
  AFTER INSERT OR UPDATE OR DELETE ON expenses
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');

-- ---------------------------------------------------------------------------------------------------------------
-- outbox_messages

-- The queue of the mirrors: one row per channel for every event that leaves the app. Written in the transaction of
-- the document; sent later, with retries, by the tickets of the channels. A row is about a document or about a trip
-- (a driver closing a trip makes no document).
CREATE TABLE outbox_messages (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id    bigint NOT NULL REFERENCES companies (id),
  channel       text NOT NULL CONSTRAINT outbox_messages_channel_check CHECK (channel IN ('telegram', 'sheets', 'onec')),
  event         text NOT NULL CONSTRAINT outbox_messages_event_check CHECK (event IN ('created', 'hidden', 'proof_added', 'trip_closed')),
  document_id   uuid,
  trip_id       bigint,
  attachment_id bigint,
  status        text NOT NULL DEFAULT 'pending' CONSTRAINT outbox_messages_status_check CHECK (status IN ('pending', 'sent', 'failed')),
  attempts      integer NOT NULL DEFAULT 0 CONSTRAINT outbox_messages_attempts_check CHECK (attempts >= 0),
  -- Not before this moment.
  next_try_at   timestamptz NOT NULL DEFAULT now(),
  -- What the channel calls what was sent: the id of the Telegram message, the row of the sheet.
  external_ref  text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    bigint,
  CONSTRAINT outbox_messages_document_fkey FOREIGN KEY (company_id, document_id) REFERENCES documents (company_id, id),
  CONSTRAINT outbox_messages_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT outbox_messages_subject_check CHECK (document_id IS NOT NULL OR trip_id IS NOT NULL),
  CONSTRAINT outbox_messages_attachment_check CHECK (attachment_id IS NULL OR event = 'proof_added'),
  -- Two CHECKs, because two tickets lift them: 6 brings the trips, 12 the attachments.
  CONSTRAINT outbox_messages_no_trips_yet CHECK (trip_id IS NULL),
  CONSTRAINT outbox_messages_no_attachments_yet CHECK (attachment_id IS NULL),
  -- An event goes to a channel once; a second file of the same expense is a message of its own.
  CONSTRAINT outbox_messages_event_key UNIQUE NULLS NOT DISTINCT (company_id, channel, event, document_id, trip_id, attachment_id)
);

-- The queue: what is due.
CREATE INDEX outbox_messages_queue_idx ON outbox_messages (status, next_try_at);
