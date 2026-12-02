-- Opening balances (ticket 19) and the end of the month (ticket 17). No table: both tickets write documents of kinds
-- the journal has had from the start. One rule is added, and it is about new lines only, and one column of the
-- settings that every company that is there gets a value of, so the migration applies to a database that holds
-- documents of every kind.
--
-- THE MONTHS THAT ENDED BEFORE THIS MIGRATION WAIT FOR THE ADMIN. From this version on the server closes every month
-- that has ended by itself, and a closed month never opens again. A company that has kept its books for months would
-- have all of them closed some seconds after the first start of the new version: before anyone has entered the
-- opening balances of the wallets and of the debts (which only this version can take) on the launch day they belong
-- to, and before anyone has looked at what the closing would write. `auto_close_since` is the moment the server
-- learned to close the months of a company: the run that goes by itself leaves a month that had ended before that
-- day to the admin, who closes it by hand, and closes the later ones by itself. It is the moment of this migration
-- for the companies that are there, and NULL (no such limit: the company has never lived without the closing) for
-- every company made afterwards; no route changes it. The time zone of the installation says which day the moment
-- falls on (the server reads it, not the database).
ALTER TABLE company_settings ADD COLUMN auto_close_since timestamptz DEFAULT now();
ALTER TABLE company_settings ALTER COLUMN auto_close_since DROP DEFAULT;

-- AN OPENING BALANCE IS NO INCOME AND NO EXPENSE. A document of kind 'opening_balance' says what there was on the day
-- the books began: money in the cash desk, money a driver held, what a client owed, each against the capital of the
-- owner. Its lines stand on those four accounts and on no other. A line of income, of an expense, of an exchange
-- difference, of a salary to pay or of an advance on its way would put the launch day into the profit of a trip, of
-- a truck or of the company, which is exactly what an opening balance must never do. The server posts no such line;
-- this is the database refusing one whoever writes it.
--
-- The check lives in the trigger that every new line already passes (it has read the kind of the document), so a
-- line costs no second look at `documents`. A reversal of an opening balance is of kind 'reversal': it copies the
-- lines of its target (documents_reversal_mirror), so it carries the same accounts and nothing else.
CREATE OR REPLACE FUNCTION entry_lines_before_insert() RETURNS trigger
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
  -- An opening balance: the desk, a wallet or a debt against the capital of the owner, and nothing else.
  IF doc.kind = 'opening_balance' AND NEW.account NOT IN ('cash', 'driver_wallet', 'client_receivable', 'owner_equity') THEN
    RAISE EXCEPTION 'an opening balance has no line of %: it is the desk, a wallet or a debt against the capital of the owner', NEW.account
      USING ERRCODE = 'check_violation', CONSTRAINT = 'entry_lines_opening_account_check';
  END IF;
  NEW.created_at := doc.created_at;
  NEW.created_by := doc.created_by;
  RETURN NEW;
END;
$$;
