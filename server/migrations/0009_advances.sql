-- Advances to drivers, and the driver's wallet.
-- See docs/data-model.md, sections 1, 4, 5.4, 5.5, 6 and 7, and docs/spec.md, section 7.
--
-- The owner hands a driver money under report. Until the driver says in the app that the money is in his hands it
-- stands on the account "issued, not confirmed" (advance_pending); the confirmation moves it to the driver's wallet
-- (driver_wallet), at the value it was issued at. An advance is a form (section 4): its own permanent id, a pointer
-- at its current document of issue (kind 'advance_issue') and, once confirmed, a pointer at the document of the
-- confirmation (kind 'advance_confirm').
--
-- A return of money from a wallet to the cash desk has no table: it is a document of kind 'wallet_return' whose
-- wallet line names the driver, and there is nothing more to say about it (it is never corrected: it is cancelled
-- and recorded anew). The wallet itself is a sum over the journal and is kept nowhere.
--
-- What the database keeps here, whatever the code above it does:
--   * an advance names a driver of its company, and a trip only of that driver;
--   * the two pointers are documents of the company of the right kinds, each pointed at by one advance at most, and
--     never one and the same document;
--   * "confirmed" is one fact: the pointer at the confirmation, its moment and nothing else;
--   * the driver, the trip, the currency and the amount change only together with the document of issue (the
--     correction: the old document is replaced by the new one), and not at all once the advance is confirmed;
--   * an advance is confirmed only while its issue stands, and its issue is reversed only while it is not confirmed;
--   * a confirmation is taken back by reversing its document, and only so;
--   * an advance is never deleted (the rules above are kept through its row: without it the issue of a confirmed
--     advance could be reversed), and what is said once stays said: its id, who issued it and when, and who
--     confirmed a confirmation that stands and when;
--   * the documents say what the advance says: the issue debits advance_pending of the driver by the amount, against
--     the cash desk; the confirmation moves exactly that line to the wallet, with its rate and its US cents, so
--     advance_pending ends at nothing in the currency and in dollars.
--
-- THE ORDER OF THE LOCKS: the row of the advance first (FOR UPDATE), then its documents. The server takes them in
-- that order in every request; the triggers below take the same rows and so wait for a request that is on its way.
--
-- Nothing here touches a row that exists: the migration applies to a database that holds trips, loads, payments and
-- documents.

CREATE TABLE advances (
  -- Made by the client: a request sent twice over a bad connection is stored once.
  id                  uuid PRIMARY KEY,
  company_id          bigint NOT NULL REFERENCES companies (id),
  driver_id           bigint NOT NULL,
  -- The trip the money was handed out for, when there is one: a trip of this very driver.
  trip_id             bigint,
  amount_minor        bigint NOT NULL CONSTRAINT advances_amount_check CHECK (amount_minor > 0),
  currency_code       text NOT NULL,
  -- 1:1 with the current document of issue.
  issue_document_id   uuid NOT NULL,
  issue_kind          text NOT NULL DEFAULT 'advance_issue' CONSTRAINT advances_issue_kind_check CHECK (issue_kind = 'advance_issue'),
  -- 1:1 with the document of the confirmation; empty until the driver confirms, and again after the confirmation
  -- is taken back. The kind is always there, so the triple is checked whenever the pointer is filled (rule 11).
  confirm_document_id uuid,
  confirm_kind        text NOT NULL DEFAULT 'advance_confirm' CONSTRAINT advances_confirm_kind_check CHECK (confirm_kind = 'advance_confirm'),
  confirmed_at        timestamptz,
  confirmed_by        bigint,
  created_at          timestamptz NOT NULL DEFAULT now(),
  created_by          bigint,
  CONSTRAINT advances_company_id_key UNIQUE (company_id, id),
  CONSTRAINT advances_driver_fkey FOREIGN KEY (company_id, driver_id) REFERENCES drivers (company_id, id),
  -- The trip singly (rule 11), and the pair: an advance is not tied to a trip of another driver.
  CONSTRAINT advances_trip_fkey FOREIGN KEY (company_id, trip_id) REFERENCES trips (company_id, id),
  CONSTRAINT advances_trip_driver_fkey FOREIGN KEY (company_id, trip_id, driver_id) REFERENCES trips (company_id, id, driver_id),
  -- Only a currency the company works with (rule 4 of section 1).
  CONSTRAINT advances_currency_fkey FOREIGN KEY (company_id, currency_code) REFERENCES company_currencies (company_id, currency_code),
  -- Documents of this company and of these kinds. Deferred: the document, the form and the lines go in in one
  -- transaction in any order.
  CONSTRAINT advances_issue_document_key UNIQUE (issue_document_id),
  CONSTRAINT advances_issue_document_fkey FOREIGN KEY (company_id, issue_document_id, issue_kind)
    REFERENCES documents (company_id, id, kind) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT advances_confirm_document_key UNIQUE (confirm_document_id),
  CONSTRAINT advances_confirm_document_fkey FOREIGN KEY (company_id, confirm_document_id, confirm_kind)
    REFERENCES documents (company_id, id, kind) DEFERRABLE INITIALLY DEFERRED,
  -- Confirmed is one fact: the document and the moment come and go together.
  CONSTRAINT advances_confirmed_check CHECK ((confirm_document_id IS NULL) = (confirmed_at IS NULL)),
  -- Who confirmed, only with the moment; empty with a moment is the system (rule 3).
  CONSTRAINT advances_confirmed_by_check CHECK (confirmed_by IS NULL OR confirmed_at IS NOT NULL),
  CONSTRAINT advances_documents_differ_check CHECK (issue_document_id <> confirm_document_id),
  -- People through their membership; company_id is NOT NULL, so each pair is checked whenever it is filled.
  CONSTRAINT advances_confirmed_by_fkey FOREIGN KEY (company_id, confirmed_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT advances_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id)
);

-- The advances of a driver: his page, and what waits for his confirmation.
CREATE INDEX advances_driver_idx ON advances (company_id, driver_id);
-- The advances of a trip, and the check of the keys above when a trip changes its driver.
CREATE INDEX advances_trip_idx ON advances (company_id, trip_id) WHERE trip_id IS NOT NULL;

-- An advance is born issued, not confirmed, and does not move to another company. What it says about the money (the
-- driver, the trip, the currency, the amount) changes only in the statement that points it at a new document of
-- issue, and that document is the one the old one was replaced by: the correction of the journal, and nothing else.
-- A confirmed advance is not corrected at all. It is confirmed only while its issue stands, by a document that
-- stands, and a confirmation is not swapped for another: it is taken back first.
--
-- An advance is never deleted. Everything the database keeps about the money of an advance it keeps through this row
-- (documents_advance_reversal finds the advance of a document by it): with the row gone, the issue of a confirmed
-- advance could be reversed, and the wallet would keep money the cash desk has taken back. A cancelled advance stays,
-- pointing at its hidden issue. Its id, who issued it and when do not change; nor do the moment and the author of a
-- confirmation that stands (they come and go with the pointer at it, and with nothing else).
CREATE FUNCTION advances_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  hidden timestamptz;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'advance %: advances are never deleted, their issue is reversed', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'advances_immutable';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.confirm_document_id IS NOT NULL THEN
      RAISE EXCEPTION 'advance %: a new advance is issued, not confirmed', NEW.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'advances_new_check';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.company_id <> OLD.company_id THEN
    RAISE EXCEPTION 'advance %: an advance does not move to another company', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'advances_company_fixed';
  END IF;
  IF NEW.id <> OLD.id OR NEW.created_at <> OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'advance %: its id, who issued it and when do not change', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'advances_origin_fixed';
  END IF;
  -- A pointer that comes or goes with the wrong moment is left to advances_confirmed_check.
  IF OLD.confirm_document_id IS NOT NULL AND NEW.confirm_document_id = OLD.confirm_document_id
     AND (NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at OR NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by) THEN
    RAISE EXCEPTION 'advance %: who confirmed it and when does not change while the confirmation stands', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'advances_confirmation_fixed';
  END IF;
  IF NEW.issue_document_id <> OLD.issue_document_id THEN
    IF OLD.confirm_document_id IS NOT NULL OR NEW.confirm_document_id IS NOT NULL THEN
      RAISE EXCEPTION 'advance %: a confirmed advance is not corrected', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'advances_confirmed_fixed';
    END IF;
    PERFORM 1 FROM documents
      WHERE company_id = OLD.company_id AND id = OLD.issue_document_id AND replaced_by_document_id = NEW.issue_document_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'advance %: its issue % was not replaced by %', OLD.id, OLD.issue_document_id, NEW.issue_document_id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'advances_correction_only';
    END IF;
  ELSIF NEW.driver_id <> OLD.driver_id OR NEW.trip_id IS DISTINCT FROM OLD.trip_id
        OR NEW.amount_minor <> OLD.amount_minor OR NEW.currency_code <> OLD.currency_code THEN
    RAISE EXCEPTION 'advance %: the driver, the trip, the currency and the amount change only with a new document of issue', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'advances_correction_only';
  END IF;
  IF NEW.confirm_document_id IS NOT NULL AND NEW.confirm_document_id IS DISTINCT FROM OLD.confirm_document_id THEN
    IF OLD.confirm_document_id IS NOT NULL THEN
      RAISE EXCEPTION 'advance %: it is confirmed already; the confirmation is taken back before another is written', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'advances_confirm_once';
    END IF;
    -- Locked: a cancellation of the issue on its way waits for this confirmation, or this one sees it done.
    SELECT hidden_at INTO hidden FROM documents WHERE company_id = NEW.company_id AND id = NEW.issue_document_id FOR SHARE;
    IF hidden IS NOT NULL THEN
      RAISE EXCEPTION 'advance %: its issue is cancelled, there is nothing to confirm', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'advances_issue_cancelled';
    END IF;
    -- A document that is not there, or of another kind, is left to the foreign key.
    SELECT hidden_at INTO hidden FROM documents WHERE company_id = NEW.company_id AND id = NEW.confirm_document_id;
    IF hidden IS NOT NULL THEN
      RAISE EXCEPTION 'advance %: document % is reversed, it confirms nothing', OLD.id, NEW.confirm_document_id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'advances_confirm_hidden';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER advances_guard
  BEFORE INSERT OR UPDATE OR DELETE ON advances
  FOR EACH ROW EXECUTE FUNCTION advances_guard();

-- Nor all of them at once (the refusal is named advances_immutable, as the one of a single row is).
CREATE TRIGGER advances_no_truncate
  BEFORE TRUNCATE ON advances
  FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();

-- The earlier driver, trip, amount and currency of an advance, every document it has pointed at, and every
-- confirmation given and taken back.
CREATE TRIGGER advances_audit
  AFTER INSERT OR UPDATE OR DELETE ON advances
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');

-- What cannot be reversed while what depends on it stands (section 5.4, "Правка и отмена"): the issue of an advance
-- while its confirmation stands (the money is in the wallet: the confirmation is taken back first), and a
-- confirmation an advance still points at (the advance lets go of it in the same transaction, before the reversal).
-- The row of the advance is locked, so a confirmation on its way is waited for.
CREATE FUNCTION documents_advance_reversal() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  advance record;
BEGIN
  SELECT id, confirm_document_id INTO advance
    FROM advances WHERE company_id = NEW.company_id AND issue_document_id = NEW.reverses_document_id FOR UPDATE;
  IF FOUND AND advance.confirm_document_id IS NOT NULL THEN
    RAISE EXCEPTION 'advance %: its issue is not reversed while its confirmation stands', advance.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'advances_issue_confirmed';
  END IF;
  SELECT id INTO advance
    FROM advances WHERE company_id = NEW.company_id AND confirm_document_id = NEW.reverses_document_id FOR UPDATE;
  IF FOUND THEN
    RAISE EXCEPTION 'advance %: it still points at confirmation %; it lets go of it before the reversal', advance.id, NEW.reverses_document_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'advances_confirm_pointed';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER documents_advance_reversal
  AFTER INSERT ON documents
  FOR EACH ROW WHEN (NEW.kind = 'reversal') EXECUTE FUNCTION documents_advance_reversal();

-- The other half: an advance that let go of its confirmation has had it reversed by the time the transaction
-- commits. Otherwise the money would stay in the wallet while the advance waits to be confirmed a second time.
CREATE FUNCTION advances_confirm_released() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM documents WHERE company_id = OLD.company_id AND id = OLD.confirm_document_id AND hidden_at IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'advance %: it let go of confirmation %, which still stands', OLD.id, OLD.confirm_document_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'advances_confirm_left';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER advances_confirm_released
  AFTER UPDATE ON advances
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.confirm_document_id IS NOT NULL AND NEW.confirm_document_id IS DISTINCT FROM OLD.confirm_document_id)
  EXECUTE FUNCTION advances_confirm_released();

-- What an advance and its documents must say together when the transaction commits.
--
--   * The issue: two lines, a debit of advance_pending of the driver of the advance, in its currency and of its
--     amount, and the same amount out of the cash desk; the document is about the trip of the advance.
--   * The confirmation: two lines, the line of advance_pending of the issue with the sign turned, and the same line
--     on driver_wallet: the same driver, currency, amount, rate and US cents. The transfer is at the carrying value,
--     so what the issue put on advance_pending the confirmation takes off to the cent.
--
-- A document that is not there or is of another kind is left to the foreign keys of the pointers.
CREATE FUNCTION advances_assert(p_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  advance advances%ROWTYPE;
  issue   documents%ROWTYPE;
BEGIN
  SELECT * INTO advance FROM advances WHERE id = p_id;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO issue FROM documents WHERE company_id = advance.company_id AND id = advance.issue_document_id AND kind = 'advance_issue';
  IF NOT FOUND THEN RETURN; END IF;
  IF issue.trip_id IS DISTINCT FROM advance.trip_id
     OR (SELECT count(*) FROM entry_lines WHERE document_id = issue.id) <> 2
     OR NOT EXISTS (SELECT 1 FROM entry_lines
                     WHERE document_id = issue.id AND account = 'advance_pending' AND driver_id = advance.driver_id
                       AND currency_code = advance.currency_code AND amount_minor = advance.amount_minor)
     OR NOT EXISTS (SELECT 1 FROM entry_lines
                     WHERE document_id = issue.id AND account = 'cash'
                       AND currency_code = advance.currency_code AND amount_minor = -advance.amount_minor) THEN
    RAISE EXCEPTION 'advance %: document % is not its issue: the driver, the trip, the currency or the amount differ', advance.id, issue.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'advances_issue_mirror';
  END IF;
  IF advance.confirm_document_id IS NULL THEN RETURN; END IF;
  PERFORM 1 FROM documents WHERE company_id = advance.company_id AND id = advance.confirm_document_id AND kind = 'advance_confirm';
  IF NOT FOUND THEN RETURN; END IF;
  IF (SELECT count(*) FROM entry_lines WHERE document_id = advance.confirm_document_id) <> 2
     OR NOT EXISTS (
       SELECT 1
         FROM entry_lines i
         JOIN entry_lines w ON w.document_id = advance.confirm_document_id AND w.account = 'driver_wallet'
         JOIN entry_lines p ON p.document_id = advance.confirm_document_id AND p.account = 'advance_pending'
        WHERE i.document_id = issue.id AND i.account = 'advance_pending'
          AND w.driver_id = i.driver_id AND w.currency_code = i.currency_code AND w.amount_minor = i.amount_minor
          AND w.units_per_usd = i.units_per_usd AND w.usd_minor = i.usd_minor
          AND p.driver_id = i.driver_id AND p.currency_code = i.currency_code AND p.amount_minor = -i.amount_minor
          AND p.units_per_usd = i.units_per_usd AND p.usd_minor = -i.usd_minor) THEN
    RAISE EXCEPTION 'advance %: confirmation % does not move what the issue put on advance_pending, at the value it was issued at', advance.id, advance.confirm_document_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'advances_confirm_mirror';
  END IF;
END;
$$;

CREATE FUNCTION advances_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM advances_assert(NEW.id);
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER advances_check
  AFTER INSERT OR UPDATE ON advances
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION advances_check();

-- A line added to a document of an advance after the advance was checked (a transaction may ask for its deferred
-- checks early, SET CONSTRAINTS ALL IMMEDIATE, and go on writing) has the advance checked again at commit.
CREATE FUNCTION entry_lines_advance_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  advance uuid;
BEGIN
  FOR advance IN
    SELECT id FROM advances WHERE issue_document_id = NEW.document_id OR confirm_document_id = NEW.document_id
  LOOP
    PERFORM advances_assert(advance);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER entry_lines_advance_check
  AFTER INSERT ON entry_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION entry_lines_advance_check();
