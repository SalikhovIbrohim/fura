-- Cash desks: the desk of the owner and the desks of his office helpers (docs/spec.md, section 17; docs/data-model.md,
-- 5.4 and 5.5).
--
-- The journal keeps one account of cash, and stays as it is. A desk of an office member is a mark beside it:
--
--   * cash_desks: one desk per office member, kept by the admin.
--   * desk_documents: "the cash of this document went through this desk". Written by the database alone: a
--     document an office member writes is marked with his desk, the reversal of a marked document carries the same
--     mark, and so does the document that replaces a marked one when it is corrected. So a desk holds what its
--     member took in and paid out, whoever corrects or cancels it later.
--   * desk_transfers: money handed from a desk to the owner's desk or back. It counts once the receiver has
--     confirmed it; until then the money is in the desk of the sender. No document of the journal: the cash of the
--     company does not change when it moves between desks.
--
-- The balance of a desk is the cash lines of its marked documents plus the confirmed transfers in, minus those out.
-- The owner's desk is everything else: the cash account minus the desks. A revaluation is not marked (amounts of a
-- desk are kept in their currencies; the dollar value of the cash is revalued as one).

CREATE TABLE cash_desks (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id bigint NOT NULL REFERENCES companies (id),
  name       text NOT NULL CHECK (btrim(name) <> ''),
  -- The office member whose desk it is.
  user_id    bigint NOT NULL,
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by bigint,
  CONSTRAINT cash_desks_company_id_id_key UNIQUE (company_id, id),
  -- 1:1: a member has one desk.
  CONSTRAINT cash_desks_member_key UNIQUE (company_id, user_id),
  CONSTRAINT cash_desks_member_fkey FOREIGN KEY (company_id, user_id) REFERENCES memberships (company_id, user_id),
  CONSTRAINT cash_desks_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id)
);

-- A desk is given to a member of the office, and its member does not change.
CREATE FUNCTION cash_desks_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'cash desk %: nothing is deleted', OLD.id USING ERRCODE = 'check_violation', CONSTRAINT = 'cash_desks_immutable';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.id <> OLD.id OR NEW.company_id <> OLD.company_id OR NEW.user_id <> OLD.user_id) THEN
    RAISE EXCEPTION 'cash desk %: its member does not change', OLD.id USING ERRCODE = 'check_violation', CONSTRAINT = 'cash_desks_immutable';
  END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM memberships WHERE company_id = NEW.company_id AND user_id = NEW.user_id AND role = 'office';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'a cash desk is given to a member of the office' USING ERRCODE = 'check_violation', CONSTRAINT = 'cash_desks_office';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER cash_desks_guard
  BEFORE INSERT OR UPDATE OR DELETE ON cash_desks
  FOR EACH ROW EXECUTE FUNCTION cash_desks_guard();

CREATE TRIGGER cash_desks_audit
  AFTER INSERT OR UPDATE OR DELETE ON cash_desks
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');

CREATE TABLE desk_documents (
  document_id  uuid PRIMARY KEY,
  company_id   bigint NOT NULL REFERENCES companies (id),
  cash_desk_id bigint NOT NULL,
  CONSTRAINT desk_documents_document_fkey FOREIGN KEY (company_id, document_id) REFERENCES documents (company_id, id),
  CONSTRAINT desk_documents_desk_fkey FOREIGN KEY (company_id, cash_desk_id) REFERENCES cash_desks (company_id, id)
);

-- The documents of a desk.
CREATE INDEX desk_documents_desk_idx ON desk_documents (company_id, cash_desk_id);

CREATE FUNCTION desk_documents_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'the desk of document % does not change', OLD.document_id USING ERRCODE = 'check_violation', CONSTRAINT = 'desk_documents_immutable';
END;
$$;

CREATE TRIGGER desk_documents_guard
  BEFORE UPDATE OR DELETE ON desk_documents
  FOR EACH ROW EXECUTE FUNCTION desk_documents_guard();

CREATE TRIGGER desk_documents_no_truncate
  BEFORE TRUNCATE ON desk_documents
  FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();

-- A new document: the reversal of a marked document is marked like it; a document written by an office member who
-- has a desk in use is marked with that desk.
CREATE FUNCTION documents_desk_mark() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  desk bigint;
BEGIN
  IF NEW.reverses_document_id IS NOT NULL THEN
    SELECT cash_desk_id INTO desk FROM desk_documents WHERE document_id = NEW.reverses_document_id;
  ELSIF NEW.created_by IS NOT NULL THEN
    SELECT d.id INTO desk
      FROM cash_desks d
      JOIN memberships m ON m.company_id = d.company_id AND m.user_id = d.user_id AND m.role = 'office'
     WHERE d.company_id = NEW.company_id AND d.user_id = NEW.created_by AND d.is_active;
  END IF;
  IF desk IS NOT NULL THEN
    INSERT INTO desk_documents (document_id, company_id, cash_desk_id) VALUES (NEW.id, NEW.company_id, desk);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER documents_desk_mark
  AFTER INSERT ON documents
  FOR EACH ROW EXECUTE FUNCTION documents_desk_mark();

-- A correction: the document that replaces a marked one is marked like it (and not by who corrected it).
CREATE FUNCTION documents_desk_replaced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  desk bigint;
BEGIN
  SELECT cash_desk_id INTO desk FROM desk_documents WHERE document_id = NEW.id;
  IF desk IS NOT NULL THEN
    INSERT INTO desk_documents (document_id, company_id, cash_desk_id) VALUES (NEW.replaced_by_document_id, NEW.company_id, desk)
    ON CONFLICT (document_id) DO NOTHING;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER documents_desk_replaced
  AFTER UPDATE OF replaced_by_document_id ON documents
  FOR EACH ROW WHEN (NEW.replaced_by_document_id IS NOT NULL AND OLD.replaced_by_document_id IS NULL)
  EXECUTE FUNCTION documents_desk_replaced();

CREATE TABLE desk_transfers (
  -- Made by the client: a request sent twice over a bad connection is stored once.
  id            uuid PRIMARY KEY,
  company_id    bigint NOT NULL REFERENCES companies (id),
  -- Empty is the desk of the owner. Exactly one side is a desk of the office.
  from_desk_id  bigint,
  to_desk_id    bigint,
  currency_code text NOT NULL,
  amount_minor  bigint NOT NULL CONSTRAINT desk_transfers_amount_check CHECK (amount_minor > 0),
  status        text NOT NULL DEFAULT 'pending' CONSTRAINT desk_transfers_status_check CHECK (status IN ('pending', 'confirmed', 'cancelled')),
  decided_at    timestamptz,
  decided_by    bigint,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    bigint,
  CONSTRAINT desk_transfers_company_id_key UNIQUE (company_id, id),
  CONSTRAINT desk_transfers_sides_check CHECK (num_nonnulls(from_desk_id, to_desk_id) = 1),
  CONSTRAINT desk_transfers_from_fkey FOREIGN KEY (company_id, from_desk_id) REFERENCES cash_desks (company_id, id),
  CONSTRAINT desk_transfers_to_fkey FOREIGN KEY (company_id, to_desk_id) REFERENCES cash_desks (company_id, id),
  CONSTRAINT desk_transfers_currency_fkey FOREIGN KEY (company_id, currency_code) REFERENCES company_currencies (company_id, currency_code),
  CONSTRAINT desk_transfers_decided_by_fkey FOREIGN KEY (company_id, decided_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT desk_transfers_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT desk_transfers_decided_check CHECK ((status = 'pending') = (decided_at IS NULL))
);

CREATE INDEX desk_transfers_from_idx ON desk_transfers (company_id, from_desk_id, status);
CREATE INDEX desk_transfers_to_idx ON desk_transfers (company_id, to_desk_id, status);

-- What was sent stays what was sent; a transfer is decided once; nothing is deleted.
CREATE FUNCTION desk_transfers_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'transfer %: nothing is deleted', OLD.id USING ERRCODE = 'check_violation', CONSTRAINT = 'desk_transfers_immutable';
  END IF;
  IF OLD.status <> 'pending' OR NEW.id <> OLD.id OR NEW.company_id <> OLD.company_id OR NEW.from_desk_id IS DISTINCT FROM OLD.from_desk_id
     OR NEW.to_desk_id IS DISTINCT FROM OLD.to_desk_id OR NEW.currency_code <> OLD.currency_code OR NEW.amount_minor <> OLD.amount_minor
     OR NEW.created_at <> OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'transfer %: only a pending transfer is decided, and only its decision is written', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'desk_transfers_immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER desk_transfers_guard
  BEFORE UPDATE OR DELETE ON desk_transfers
  FOR EACH ROW EXECUTE FUNCTION desk_transfers_guard();

CREATE TRIGGER desk_transfers_no_truncate
  BEFORE TRUNCATE ON desk_transfers
  FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();

CREATE TRIGGER desk_transfers_audit
  AFTER INSERT OR UPDATE OR DELETE ON desk_transfers
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');
