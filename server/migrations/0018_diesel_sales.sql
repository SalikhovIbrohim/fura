-- The sale of diesel (docs/spec.md, section 17; docs/data-model.md, 5.4 and 5.5).
--
-- Back in Tashkent the owner drains what is left in the tanks and sells it himself. He says which truck, which trip,
-- how many litres and for how much; the money comes into the cash desk and is income of that trip and truck. It is
-- income of no load, so:
--
--   * a new kind of document, 'diesel_sale': Dr cash / Cr income (the trip and its truck, no load);
--   * a line of income may now come without a load, but only in such a document (entry_lines_income_load) and
--     never without its trip and truck;
--   * diesel_sales: the form, with the litres. It is never corrected: a wrong sale is cancelled (its document is
--     reversed, the row stays pointing at the hidden document) and recorded anew.

ALTER TABLE documents
  DROP CONSTRAINT documents_kind_check,
  ADD CONSTRAINT documents_kind_check CHECK (kind IN (
    'load_accrual', 'client_payment', 'advance_issue', 'advance_confirm', 'exchange',
    'driver_expense', 'wallet_return', 'cash_expense', 'salary_accrual', 'salary_payout',
    'salary_offset', 'revaluation', 'owner_contribution', 'owner_withdrawal',
    'opening_balance', 'diesel_sale', 'reversal'));

-- As in 0006 but for the income: the trip and the truck always, the load when it is the income of a load.
ALTER TABLE entry_lines
  DROP CONSTRAINT entry_lines_dimensions_check,
  ADD CONSTRAINT entry_lines_dimensions_check CHECK (CASE account
    WHEN 'cash'              THEN num_nonnulls(driver_id, client_id, trip_id, truck_id, load_id, category_id) = 0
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

-- Income without a load is the sale of diesel (or the reversal of one), and income of a sale of diesel has no load.
CREATE FUNCTION entry_lines_income_load() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  doc_kind text;
BEGIN
  SELECT COALESCE(target.kind, d.kind) INTO doc_kind
    FROM documents d
    LEFT JOIN documents target ON target.company_id = d.company_id AND target.id = d.reverses_document_id
   WHERE d.id = NEW.document_id;
  IF (doc_kind = 'diesel_sale') <> (NEW.load_id IS NULL) THEN
    RAISE EXCEPTION 'income without a load is written by a sale of diesel and by nothing else'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'entry_lines_income_load';
  END IF;
  RETURN NEW;
END;
$$;

-- After the row is checked: what the table of accounts refuses, it refuses first.
CREATE TRIGGER entry_lines_income_load
  AFTER INSERT ON entry_lines
  FOR EACH ROW WHEN (NEW.account = 'income') EXECUTE FUNCTION entry_lines_income_load();

CREATE TABLE diesel_sales (
  -- Made by the client: a request sent twice over a bad connection is stored once.
  id            uuid PRIMARY KEY,
  company_id    bigint NOT NULL REFERENCES companies (id),
  document_id   uuid NOT NULL,
  doc_kind      text NOT NULL DEFAULT 'diesel_sale' CONSTRAINT diesel_sales_doc_kind_check CHECK (doc_kind = 'diesel_sale'),
  trip_id       bigint NOT NULL,
  truck_id      bigint NOT NULL,
  -- Thousandths of a litre.
  liters_milli  bigint NOT NULL CONSTRAINT diesel_sales_liters_check CHECK (liters_milli > 0),
  amount_minor  bigint NOT NULL CONSTRAINT diesel_sales_amount_check CHECK (amount_minor > 0),
  currency_code text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    bigint,
  CONSTRAINT diesel_sales_company_id_key UNIQUE (company_id, id),
  -- 1:1 with its document, of this company and of this kind. Deferred: the document and the form go in in one transaction.
  CONSTRAINT diesel_sales_document_key UNIQUE (document_id),
  CONSTRAINT diesel_sales_document_fkey FOREIGN KEY (company_id, document_id, doc_kind) REFERENCES documents (company_id, id, kind) DEFERRABLE INITIALLY DEFERRED,
  -- The trip, and the truck of that very trip.
  CONSTRAINT diesel_sales_trip_truck_fkey FOREIGN KEY (company_id, trip_id, truck_id) REFERENCES trips (company_id, id, truck_id),
  CONSTRAINT diesel_sales_currency_fkey FOREIGN KEY (company_id, currency_code) REFERENCES company_currencies (company_id, currency_code),
  CONSTRAINT diesel_sales_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id)
);

-- The litres sold from a truck over a period.
CREATE INDEX diesel_sales_truck_idx ON diesel_sales (company_id, truck_id);

-- A sale is what it was written as: neither changed nor deleted.
CREATE FUNCTION diesel_sales_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'sale of diesel %: a sale is cancelled and recorded anew, never changed', OLD.id
    USING ERRCODE = 'check_violation', CONSTRAINT = 'diesel_sales_immutable';
END;
$$;

CREATE TRIGGER diesel_sales_guard
  BEFORE UPDATE OR DELETE ON diesel_sales
  FOR EACH ROW EXECUTE FUNCTION diesel_sales_guard();

CREATE TRIGGER diesel_sales_no_truncate
  BEFORE TRUNCATE ON diesel_sales
  FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();
