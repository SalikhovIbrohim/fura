-- Reference exchange rates, and three guards the last review asked for.
-- See docs/data-model.md, sections 1, 4 and 5.2.

-- The reference rate of a currency of a company to the US dollar on a day: how many units of the currency one
-- dollar buys. Suggested from the official rate of the Central Bank of Uzbekistan ('cbu'); the admin may set it by
-- hand ('manual'), and a rate set by hand is never replaced by the bank's. Everything later is valued by it.
--
-- There is no row for the dollar: its rate is 1 by definition (the CHECK). A day without a row takes the rate of the
-- nearest earlier day (rateOn in server/src/rates.ts).
CREATE TABLE rates (
  company_id    bigint NOT NULL REFERENCES companies (id),
  currency_code text NOT NULL,
  -- The business day the rate is of: a calendar date in the time zone of the installation (TIME_ZONE).
  day           date NOT NULL,
  units_per_usd numeric(20, 8) NOT NULL CONSTRAINT rates_units_per_usd_check CHECK (units_per_usd > 0),
  source        text NOT NULL CONSTRAINT rates_source_check CHECK (source IN ('cbu', 'manual')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- NULL is the system: the background refresh.
  created_by    bigint,
  -- When the value or its source last changed, and who changed it; the same as the creation until then.
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    bigint,
  PRIMARY KEY (company_id, currency_code, day),
  -- Only a currency the company works with (rule 4 of section 1).
  CONSTRAINT rates_currency_fkey FOREIGN KEY (company_id, currency_code) REFERENCES company_currencies (company_id, currency_code),
  CONSTRAINT rates_not_usd_check CHECK (currency_code <> 'USD'),
  -- company_id is NOT NULL, so each pair is checked whenever its second column is filled (rule 11).
  CONSTRAINT rates_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT rates_updated_by_fkey FOREIGN KEY (company_id, updated_by) REFERENCES memberships (company_id, user_id)
);

-- row_id in the history is "<currency>:<day>", like "UZS:2026-11-26".
CREATE TRIGGER rates_audit
  AFTER INSERT OR UPDATE OR DELETE ON rates
  FOR EACH ROW EXECUTE FUNCTION audit_row('currency_code', 'day');

-- When the rates of a company were last read from the bank, and what went wrong the last time they were not.
-- 1:1 with companies (the primary key is the foreign key); there is no row until the first try. Not a column of
-- company_settings on purpose: it changes every few hours on its own, and every change of the settings is history.
CREATE TABLE rate_fetches (
  company_id      bigint PRIMARY KEY REFERENCES companies (id),
  -- The last time the bank's rates of the current day were read and stored; NULL until that has happened once.
  last_fetched_at timestamptz,
  -- A machine code of the last failure and its moment. A later success does not wipe them: the two moments say
  -- which came last.
  last_error      text,
  last_error_at   timestamptz,
  CONSTRAINT rate_fetches_error_check CHECK ((last_error IS NULL) = (last_error_at IS NULL))
);

-- A system category (salary, other) has no subcategories: the system writes to the category itself and must find
-- it a leaf. The check joins the one the table already makes when a subcategory is added: the same read of the
-- parent, under the same lock. The system code of a row never changes (expense_categories_fixed), so what is
-- checked here stays true. Subcategories that were added under a system category before this migration stay as
-- they are.
CREATE OR REPLACE FUNCTION expense_categories_two_levels() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  parent record;
BEGIN
  IF NEW.parent_id IS NULL THEN RETURN NEW; END IF;
  SELECT parent_id, system_code INTO parent
    FROM expense_categories
   WHERE company_id = NEW.company_id AND id = NEW.parent_id
     FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'expense category % is not a category of company %', NEW.parent_id, NEW.company_id
      USING ERRCODE = 'foreign_key_violation', CONSTRAINT = 'expense_categories_parent_fkey';
  END IF;
  IF parent.parent_id IS NOT NULL THEN
    RAISE EXCEPTION 'expense category % is a subcategory: it cannot have subcategories of its own', NEW.parent_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'expense_categories_two_levels';
  END IF;
  IF parent.system_code IS NOT NULL THEN
    RAISE EXCEPTION 'expense category % is a system category (%): it cannot have subcategories', NEW.parent_id, parent.system_code
      USING ERRCODE = 'check_violation', CONSTRAINT = 'expense_categories_system_parent';
  END IF;
  RETURN NEW;
END;
$$;

-- One plate, one truck in a company, whatever blank characters stand in it and whatever the case of its letters:
-- "01 A 123 BC", "01  A 123 BC" and "01a123bc" are the same plate. The index of 0003 dropped the blanks around
-- the plate only. The blanks are listed (the spaces of Unicode and the characters of no width), because what "\s"
-- covers depends on the locale of the database. The plate itself stays as it was typed.
--
-- Trucks that are one truck by the new rule would make the index fail with a message that names one pair at best.
-- They are looked for first, and all of them are named. Nothing is switched off or renamed here: which of the rows
-- is the real truck is for a person to say.
DO $$
DECLARE
  clashes text;
BEGIN
  SELECT string_agg(format('company %s: %s', company_id, plates), '; ' ORDER BY company_id, plates)
    INTO clashes
    FROM (
      SELECT company_id, string_agg(format('"%s" (id %s)', plate, id), ', ' ORDER BY id) AS plates
        FROM trucks
       GROUP BY company_id, upper(regexp_replace(plate, '[\s\u00A0\u1680\u2000-\u200D\u2028\u2029\u202F\u205F\u2060\u3000\uFEFF]', '', 'g'))
      HAVING count(*) > 1
    ) AS same_plate;
  IF clashes IS NOT NULL THEN
    RAISE EXCEPTION 'trucks that have one plate once spaces and the case of the letters are set aside: %. Give all but one truck of each group another plate (UPDATE trucks SET plate = ... WHERE id = ...), then start the server again', clashes;
  END IF;
END;
$$;

DROP INDEX trucks_plate_key;
CREATE UNIQUE INDEX trucks_plate_key
  ON trucks (company_id, upper(regexp_replace(plate, '[\s\u00A0\u1680\u2000-\u200D\u2028\u2029\u202F\u205F\u2060\u3000\uFEFF]', '', 'g')));
