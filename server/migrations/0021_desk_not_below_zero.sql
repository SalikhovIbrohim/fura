-- A desk of the office does not go below zero (the owner's decision of 23.12.2026; docs/spec.md, section 17).
--
-- Until now only a transfer from a desk was held by what the desk has. An expense, money handed to a driver, an
-- exchange, and the correction or the cancellation of what the desk took in could leave it with less than nothing,
-- and money sent to the owner that he has not confirmed yet could be spent a second time.
--
-- The rule, kept here so that no route can pass it by: whatever takes money out of a desk of the office (a cash line
-- below zero of a document marked with the desk, a transfer sent from it) must leave the desk, in that currency, with
-- zero or more once the transfers that wait to leave it are set aside. It is checked when the transaction ends, so a
-- correction (the old document reversed and a new one written) is judged by what it leaves, and under the lock of the
-- row of the desk, so two requests at the same moment are judged one after the other.
--
-- What brings money into a desk is never refused, and neither is anything in a desk that was below zero already as
-- long as it does not take more out. The desk of the owner (the cash account minus the desks) is not held by this.

CREATE FUNCTION cash_desk_holds(desk bigint, currency text) RETURNS numeric
LANGUAGE sql STABLE AS $$
  SELECT (SELECT COALESCE(sum(l.amount_minor), 0)
            FROM desk_documents m JOIN entry_lines l ON l.document_id = m.document_id AND l.account = 'cash' AND l.currency_code = currency
           WHERE m.cash_desk_id = desk)
       + (SELECT COALESCE(sum(amount_minor), 0) FROM desk_transfers WHERE to_desk_id = desk AND currency_code = currency AND status = 'confirmed')
       - (SELECT COALESCE(sum(amount_minor), 0) FROM desk_transfers WHERE from_desk_id = desk AND currency_code = currency AND status IN ('confirmed', 'pending'));
$$;

CREATE FUNCTION cash_desk_not_below_zero(desk bigint, currency text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  left_over numeric;
BEGIN
  -- One judgement of a desk at a time: the next one reads what this transaction leaves.
  PERFORM 1 FROM cash_desks WHERE id = desk FOR UPDATE;
  left_over := cash_desk_holds(desk, currency);
  IF left_over < 0 THEN
    RAISE EXCEPTION 'cash desk %: not enough % (% short, transfers that wait counted)', desk, currency, -left_over
      USING ERRCODE = 'check_violation', CONSTRAINT = 'cash_desks_not_enough';
  END IF;
END;
$$;

CREATE FUNCTION entry_lines_desk_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  desk bigint;
BEGIN
  SELECT cash_desk_id INTO desk FROM desk_documents WHERE document_id = NEW.document_id;
  IF desk IS NOT NULL THEN
    PERFORM cash_desk_not_below_zero(desk, NEW.currency_code);
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER entry_lines_desk_check
  AFTER INSERT ON entry_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.account = 'cash' AND NEW.amount_minor < 0)
  EXECUTE FUNCTION entry_lines_desk_check();

CREATE FUNCTION desk_transfers_desk_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM cash_desk_not_below_zero(NEW.from_desk_id, NEW.currency_code);
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER desk_transfers_desk_check
  AFTER INSERT ON desk_transfers
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.from_desk_id IS NOT NULL)
  EXECUTE FUNCTION desk_transfers_desk_check();
