-- The papers of a truck and what they cost (docs/spec.md, section 31; docs/data-model.md, 5.4 and 5.5).
--
-- MONEY. An insurance is paid at once and good for a year: the money leaves the cash on the day it is paid, and the cost
-- comes month by month over the term it buys. Until then it is an asset on an account of its own ('prepaid_cost'), kept
-- in US dollars alone and not revalued, which names the truck and the category it will be a cost of.
--   truck_paper        Dr prepaid_cost / Cr cash          the day it was paid
--   truck_paper_month  Dr expense / Cr prepaid_cost       the day a part of it begins
-- An inspection is one part, of the day it was paid.
--
-- What the database keeps here, whatever the code above it does:
--   * a paper that was paid is worth exactly what its document put on prepaid_cost, and its parts are exactly that;
--   * a part becomes a cost once, by a document of its own worth that part, and never before its day;
--   * a paper and all its documents stand and are cancelled together;
--   * what a paper says does not change: it is cancelled, once; nothing is deleted.

ALTER TABLE documents
  DROP CONSTRAINT documents_kind_check,
  ADD CONSTRAINT documents_kind_check CHECK (kind IN (
    'load_accrual', 'client_payment', 'advance_issue', 'advance_confirm', 'exchange',
    'driver_expense', 'wallet_return', 'cash_expense', 'salary_accrual', 'salary_payout',
    'salary_offset', 'revaluation', 'owner_contribution', 'owner_withdrawal',
    'opening_balance', 'diesel_sale', 'coupon_purchase', 'coupon_use', 'coupon_expired',
    'wallet_setoff', 'wallet_difference',
    'tank_opening', 'tank_arrival', 'tank_fill', 'tank_measure', 'supplier_payment',
    'truck_paper', 'truck_paper_month', 'reversal'));

-- As in 0032, and the account of what is paid ahead: of a truck, by the category it will be a cost of.
ALTER TABLE entry_lines
  DROP CONSTRAINT entry_lines_account_check,
  ADD CONSTRAINT entry_lines_account_check CHECK (account IN (
    'cash', 'advance_pending', 'driver_wallet', 'client_receivable', 'driver_payable', 'income',
    'expense', 'fx_difference', 'owner_equity', 'coupon_stock', 'tank_stock', 'supplier_payable', 'prepaid_cost')),
  ADD CONSTRAINT entry_lines_prepaid_cost_check CHECK (account <> 'prepaid_cost' OR currency_code = 'USD'),
  DROP CONSTRAINT entry_lines_dimensions_check,
  ADD CONSTRAINT entry_lines_dimensions_check CHECK (CASE account
    WHEN 'cash'              THEN num_nonnulls(driver_id, client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'coupon_stock'      THEN num_nonnulls(driver_id, client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'tank_stock'        THEN num_nonnulls(driver_id, client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'supplier_payable'  THEN num_nonnulls(driver_id, client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'prepaid_cost'      THEN num_nonnulls(truck_id, category_id) = 2 AND num_nonnulls(driver_id, client_id, trip_id, load_id) = 0
    WHEN 'owner_equity'      THEN num_nonnulls(driver_id, client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'advance_pending'   THEN driver_id IS NOT NULL AND num_nonnulls(client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'driver_wallet'     THEN driver_id IS NOT NULL AND num_nonnulls(client_id, trip_id, truck_id, load_id, category_id) = 0
    WHEN 'client_receivable' THEN client_id IS NOT NULL AND num_nonnulls(driver_id, trip_id, truck_id, category_id) = 0
    WHEN 'driver_payable'    THEN driver_id IS NOT NULL AND num_nonnulls(client_id, truck_id, load_id, category_id) = 0
    WHEN 'income'            THEN num_nonnulls(trip_id, truck_id) = 2 AND num_nonnulls(driver_id, client_id, category_id) = 0
    WHEN 'expense'           THEN category_id IS NOT NULL AND client_id IS NULL
                                  AND (trip_id IS NULL OR truck_id IS NOT NULL) AND (load_id IS NULL OR trip_id IS NOT NULL)
    WHEN 'fx_difference'     THEN num_nonnulls(driver_id, client_id, load_id, category_id) = 0
                                  AND (trip_id IS NULL) = (truck_id IS NULL)
    ELSE false
  END);

-- The account moves with the papers and with nothing else.
CREATE FUNCTION entry_lines_prepaid_cost() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  doc_kind text;
BEGIN
  SELECT COALESCE(target.kind, d.kind) INTO doc_kind
    FROM documents d
    LEFT JOIN documents target ON target.company_id = d.company_id AND target.id = d.reverses_document_id
   WHERE d.id = NEW.document_id;
  IF doc_kind NOT IN ('truck_paper', 'truck_paper_month') THEN
    RAISE EXCEPTION 'prepaid_cost is not moved by a document of kind %', doc_kind
      USING ERRCODE = 'check_violation', CONSTRAINT = 'entry_lines_prepaid_cost';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER entry_lines_prepaid_cost
  AFTER INSERT ON entry_lines
  FOR EACH ROW WHEN (NEW.account = 'prepaid_cost') EXECUTE FUNCTION entry_lines_prepaid_cost();

-- Which category a paper is a cost of: the admin may name it as he likes, so the system marks it the first time it
-- needs it (papers.ts).
ALTER TABLE expense_categories
  ADD COLUMN paper text CONSTRAINT expense_categories_paper_check CHECK (paper IN ('insurance', 'inspection')),
  ADD CONSTRAINT expense_categories_paper_key UNIQUE (company_id, paper);

-- ---------------------------------------------------------------------------------------------------------------
-- The tables

-- A paper that was renewed: through which day, and what was paid for it. The day that stands is on the truck.
CREATE TABLE truck_papers (
  -- Made by the client: a request sent twice over a bad connection is stored once.
  id            uuid PRIMARY KEY,
  company_id    bigint NOT NULL REFERENCES companies (id),
  truck_id      bigint NOT NULL,
  kind          text NOT NULL CONSTRAINT truck_papers_kind_check CHECK (kind IN ('insurance', 'inspection')),
  -- The day that stood before: a cancellation puts it back.
  was_until     date,
  valid_until   date NOT NULL,
  -- Empty when nothing was paid: the day alone was moved.
  document_id   uuid,
  doc_kind      text CONSTRAINT truck_papers_doc_kind_check CHECK (doc_kind = 'truck_paper'),
  amount_minor  bigint CONSTRAINT truck_papers_amount_check CHECK (amount_minor > 0),
  currency_code text,
  usd_minor     bigint CONSTRAINT truck_papers_usd_check CHECK (usd_minor > 0),
  cancelled_at  timestamptz,
  cancelled_by  bigint,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    bigint,
  CONSTRAINT truck_papers_company_id_key UNIQUE (company_id, id),
  -- 1:1 with its document. Deferred: the document and the form go in in one transaction.
  CONSTRAINT truck_papers_document_key UNIQUE (document_id),
  CONSTRAINT truck_papers_document_fkey FOREIGN KEY (company_id, document_id, doc_kind) REFERENCES documents (company_id, id, kind) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT truck_papers_truck_fkey FOREIGN KEY (company_id, truck_id) REFERENCES trucks (company_id, id),
  CONSTRAINT truck_papers_currency_fkey FOREIGN KEY (company_id, currency_code) REFERENCES company_currencies (company_id, currency_code),
  CONSTRAINT truck_papers_cancelled_by_fkey FOREIGN KEY (company_id, cancelled_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT truck_papers_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT truck_papers_forward_check CHECK (was_until < valid_until),
  CONSTRAINT truck_papers_paid_check CHECK (num_nonnulls(document_id, doc_kind, amount_minor, currency_code, usd_minor) IN (0, 5)),
  CONSTRAINT truck_papers_cancelled_check CHECK (cancelled_by IS NULL OR cancelled_at IS NOT NULL)
);

CREATE INDEX truck_papers_truck_idx ON truck_papers (company_id, truck_id, created_at);

-- The parts a paper becomes a cost by.
CREATE TABLE truck_paper_parts (
  paper_id    uuid NOT NULL,
  number      integer NOT NULL CONSTRAINT truck_paper_parts_number_check CHECK (number BETWEEN 1 AND 120),
  company_id  bigint NOT NULL REFERENCES companies (id),
  starts_on   date NOT NULL,
  usd_minor   bigint NOT NULL CONSTRAINT truck_paper_parts_usd_check CHECK (usd_minor > 0),
  -- The document that made it a cost; empty until its day.
  document_id uuid,
  doc_kind    text CONSTRAINT truck_paper_parts_doc_kind_check CHECK (doc_kind = 'truck_paper_month'),
  PRIMARY KEY (paper_id, number),
  CONSTRAINT truck_paper_parts_paper_fkey FOREIGN KEY (company_id, paper_id) REFERENCES truck_papers (company_id, id),
  CONSTRAINT truck_paper_parts_document_key UNIQUE (document_id),
  CONSTRAINT truck_paper_parts_document_fkey FOREIGN KEY (company_id, document_id, doc_kind) REFERENCES documents (company_id, id, kind) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT truck_paper_parts_document_check CHECK ((document_id IS NULL) = (doc_kind IS NULL))
);

CREATE INDEX truck_paper_parts_due_idx ON truck_paper_parts (starts_on) WHERE document_id IS NULL;

-- ---------------------------------------------------------------------------------------------------------------
-- What may change

CREATE FUNCTION truck_papers_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  free CONSTANT text[] := ARRAY['cancelled_at', 'cancelled_by'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.cancelled_at IS NOT NULL THEN
      RAISE EXCEPTION 'paper %: a new one is not cancelled', NEW.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'truck_papers_new_check';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' OR to_jsonb(NEW) - free IS DISTINCT FROM to_jsonb(OLD) - free
     OR (OLD.cancelled_at IS NOT NULL AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)) THEN
    RAISE EXCEPTION 'paper %: it is cancelled, once, and never changed', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'truck_papers_immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION truck_paper_parts_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  free CONSTANT text[] := ARRAY['document_id', 'doc_kind'];
BEGIN
  IF TG_OP = 'DELETE' OR to_jsonb(NEW) - free IS DISTINCT FROM to_jsonb(OLD) - free
     OR (OLD.document_id IS NOT NULL AND NEW.document_id IS DISTINCT FROM OLD.document_id) THEN
    RAISE EXCEPTION 'part % of paper %: it becomes a cost, once, and never changes', OLD.number, OLD.paper_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'truck_paper_parts_immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER truck_papers_guard BEFORE INSERT OR UPDATE OR DELETE ON truck_papers FOR EACH ROW EXECUTE FUNCTION truck_papers_guard();
CREATE TRIGGER truck_paper_parts_guard BEFORE UPDATE OR DELETE ON truck_paper_parts FOR EACH ROW EXECUTE FUNCTION truck_paper_parts_guard();
CREATE TRIGGER truck_papers_no_truncate BEFORE TRUNCATE ON truck_papers FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();
CREATE TRIGGER truck_paper_parts_no_truncate BEFORE TRUNCATE ON truck_paper_parts FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();
CREATE TRIGGER truck_papers_audit AFTER INSERT OR UPDATE OR DELETE ON truck_papers FOR EACH ROW EXECUTE FUNCTION audit_row('id');

-- ---------------------------------------------------------------------------------------------------------------
-- The papers and the journal say the same (at commit)

CREATE FUNCTION truck_paper_matches(p_paper uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  paper record;
  wrong bigint;
BEGIN
  SELECT * INTO paper FROM truck_papers WHERE id = p_paper;
  SELECT count(*) INTO wrong
    FROM (SELECT paper.document_id AS id, paper.usd_minor AS usd, NULL::date AS starts_on WHERE paper.document_id IS NOT NULL
          UNION ALL
          SELECT document_id, -usd_minor, starts_on FROM truck_paper_parts WHERE paper_id = p_paper AND document_id IS NOT NULL) said
    JOIN documents d ON d.id = said.id
   WHERE (d.hidden_at IS NULL) IS DISTINCT FROM (paper.cancelled_at IS NULL)
      OR d.doc_date < said.starts_on
      OR said.usd IS DISTINCT FROM (SELECT sum(usd_minor) FROM entry_lines WHERE document_id = d.id AND account = 'prepaid_cost' AND truck_id = paper.truck_id);
  IF wrong > 0 OR COALESCE(paper.usd_minor, 0) <> (SELECT COALESCE(sum(usd_minor), 0) FROM truck_paper_parts WHERE paper_id = p_paper) THEN
    RAISE EXCEPTION 'paper %: its parts and its documents are not worth what was paid for it', p_paper
      USING ERRCODE = 'check_violation', CONSTRAINT = 'truck_papers_whole';
  END IF;
END;
$$;

CREATE FUNCTION truck_papers_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM truck_paper_matches(NEW.id);
  RETURN NULL;
END;
$$;

CREATE FUNCTION truck_paper_parts_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM truck_paper_matches(NEW.paper_id);
  RETURN NULL;
END;
$$;

CREATE FUNCTION truck_paper_documents_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  paper uuid;
BEGIN
  SELECT COALESCE((SELECT id FROM truck_papers WHERE document_id = NEW.id), (SELECT paper_id FROM truck_paper_parts WHERE document_id = NEW.id)) INTO paper;
  IF paper IS NULL THEN
    RAISE EXCEPTION 'document %: it is of no paper of a truck', NEW.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'truck_papers_whole';
  END IF;
  PERFORM truck_paper_matches(paper);
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER truck_papers_check
  AFTER INSERT OR UPDATE ON truck_papers
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION truck_papers_check();

CREATE CONSTRAINT TRIGGER truck_paper_parts_check
  AFTER INSERT OR UPDATE ON truck_paper_parts
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION truck_paper_parts_check();

CREATE CONSTRAINT TRIGGER truck_paper_documents_check
  AFTER INSERT OR UPDATE ON documents
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.kind IN ('truck_paper', 'truck_paper_month')) EXECUTE FUNCTION truck_paper_documents_check();
