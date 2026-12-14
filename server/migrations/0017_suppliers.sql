-- Intermediaries: the passage through Uzbekistan (docs/spec.md, section 17; docs/data-model.md, 5.2 and 5.5).
--
-- On the way through Uzbekistan the driver does not pay: an intermediary pays for him, the driver writes down what
-- was paid, and the owner later pays the intermediary everything at once. Until then it is a debt to the
-- intermediary. Each such record is a request of payment_requests (0016) that names its intermediary and belongs to a
-- category whose driver_mode is 'supplier'; it waits as 'pending' (the debt), and the owner's payment turns the
-- records he pays into expenses of their trips paid from the cash desk, exactly as a paid request.
--
--   * suppliers: the list of intermediaries the admin keeps (a reference list like the clients).
--   * payment_requests.supplier_id: the intermediary a record is owed to; empty on an ordinary request.
--
-- What the database keeps: the intermediary is one of the same company, and the intermediary of a record never
-- changes. Nothing is deleted.

CREATE TABLE suppliers (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id bigint NOT NULL REFERENCES companies (id),
  name       text NOT NULL CHECK (btrim(name) <> ''),
  phone      text CHECK (btrim(phone) <> ''),
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by bigint,
  CONSTRAINT suppliers_company_id_id_key UNIQUE (company_id, id),
  CONSTRAINT suppliers_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id)
);

CREATE TRIGGER suppliers_audit
  AFTER INSERT OR UPDATE OR DELETE ON suppliers
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');

ALTER TABLE payment_requests ADD COLUMN supplier_id bigint;
ALTER TABLE payment_requests ADD CONSTRAINT payment_requests_supplier_fkey
  FOREIGN KEY (company_id, supplier_id) REFERENCES suppliers (company_id, id);

-- The debts of an intermediary.
CREATE INDEX payment_requests_supplier_idx ON payment_requests (company_id, supplier_id, status) WHERE supplier_id IS NOT NULL;

-- As 0016, and the intermediary of a record does not change either.
CREATE OR REPLACE FUNCTION payment_requests_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment request %: nothing is deleted', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_requests_immutable';
  END IF;
  IF NEW.id <> OLD.id OR NEW.company_id <> OLD.company_id OR NEW.driver_id <> OLD.driver_id OR NEW.trip_id <> OLD.trip_id
     OR NEW.truck_id <> OLD.truck_id OR NEW.category_id <> OLD.category_id OR NEW.created_at <> OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.supplier_id IS DISTINCT FROM OLD.supplier_id THEN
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
