-- Expense categories (two levels) and income types, with the starting set every company gets.
-- See docs/data-model.md, sections 1 and 5.2.

CREATE TABLE expense_categories (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id     bigint NOT NULL REFERENCES companies (id),
  -- NULL for a category, the category for a subcategory. Exactly two levels: see the triggers below.
  parent_id      bigint,
  name_ru        text NOT NULL CHECK (btrim(name_ru) <> ''),
  name_uz        text NOT NULL CHECK (btrim(name_uz) <> ''),
  -- Who may pick it.
  allow_driver   boolean NOT NULL,
  allow_owner    boolean NOT NULL,
  -- What an expense of it is tied to.
  scope_trip     boolean NOT NULL,
  scope_truck    boolean NOT NULL,
  scope_company  boolean NOT NULL,
  proof          text NOT NULL DEFAULT 'none' CHECK (proof IN ('none', 'photo', 'photo_or_video')),
  -- The form asks for liters and the odometer.
  has_fuel_fields boolean NOT NULL DEFAULT false,
  -- The form asks for the load (the dispatcher's commission).
  has_load_field boolean NOT NULL DEFAULT false,
  -- How the system finds a category without reading its name: 'salary' for the accrual of a driver's pay, 'other'
  -- for the item a driver picks when nothing fits.
  system_code    text CHECK (system_code IN ('salary', 'other')),
  onec_code      text,
  is_active      boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  created_by     bigint,
  UNIQUE (company_id, id),
  CONSTRAINT expense_categories_system_code_key UNIQUE (company_id, system_code),
  -- company_id is NOT NULL, so the pair is checked whenever parent_id is filled (rule 11): the parent is a category
  -- of the same company.
  CONSTRAINT expense_categories_parent_fkey FOREIGN KEY (company_id, parent_id) REFERENCES expense_categories (company_id, id),
  FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT expense_categories_parent_check CHECK (parent_id <> id),
  CONSTRAINT expense_categories_scope_check CHECK (scope_trip OR scope_truck OR scope_company),
  -- IS NOT DISTINCT FROM, not "=": with "=" a row without a system code would give NULL, and NULL passes a CHECK.
  CONSTRAINT expense_categories_allow_check CHECK (allow_driver OR allow_owner OR system_code IS NOT DISTINCT FROM 'salary'),
  -- The system must always find its categories in use.
  CONSTRAINT expense_categories_system_active_check CHECK (system_code IS NULL OR is_active)
);

-- A new subcategory hangs on a category, never on another subcategory.
--
-- The parent row is read and locked here, before the row is written, and a parent this statement cannot see is
-- refused here as well, not left to the foreign key. The foreign key is checked later and with a newer snapshot: a
-- parent that another transaction commits in between (a subcategory just being added) would pass it without ever
-- having been looked at, and the new row would be a third level. Once the parent is seen its own parent cannot
-- change (see expense_categories_fixed below), and the lock keeps the row as it is until this transaction ends.
CREATE FUNCTION expense_categories_two_levels() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  grandparent bigint;
BEGIN
  IF NEW.parent_id IS NULL THEN RETURN NEW; END IF;
  SELECT parent_id INTO grandparent
    FROM expense_categories
   WHERE company_id = NEW.company_id AND id = NEW.parent_id
     FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'expense category % is not a category of company %', NEW.parent_id, NEW.company_id
      USING ERRCODE = 'foreign_key_violation', CONSTRAINT = 'expense_categories_parent_fkey';
  END IF;
  IF grandparent IS NOT NULL THEN
    RAISE EXCEPTION 'expense category % is a subcategory: it cannot have subcategories of its own', NEW.parent_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'expense_categories_two_levels';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER expense_categories_two_levels
  BEFORE INSERT ON expense_categories
  FOR EACH ROW EXECUTE FUNCTION expense_categories_two_levels();

-- What never changes once the row is there: its place in the tree (to rebuild the tree an item is switched off and
-- a new one is made) and its system code.
CREATE FUNCTION expense_categories_fixed() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.parent_id IS DISTINCT FROM OLD.parent_id THEN
    RAISE EXCEPTION 'the parent of expense category % cannot be changed', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'expense_categories_parent_fixed';
  END IF;
  IF NEW.system_code IS DISTINCT FROM OLD.system_code THEN
    RAISE EXCEPTION 'the system code of expense category % cannot be changed', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'expense_categories_system_code_fixed';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER expense_categories_fixed
  BEFORE UPDATE ON expense_categories
  FOR EACH ROW EXECUTE FUNCTION expense_categories_fixed();

CREATE TRIGGER expense_categories_audit
  AFTER INSERT OR UPDATE OR DELETE ON expense_categories
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');

CREATE TABLE income_types (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id bigint NOT NULL REFERENCES companies (id),
  name_ru    text NOT NULL CHECK (btrim(name_ru) <> ''),
  name_uz    text NOT NULL CHECK (btrim(name_uz) <> ''),
  onec_code  text,
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by bigint,
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id)
);

CREATE TRIGGER income_types_audit
  AFTER INSERT OR UPDATE OR DELETE ON income_types
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');

-- The starting set of a company: the expense categories with their subcategories and the income types. The one
-- place it is written down: this migration calls it for the companies that exist, and the server calls it when a
-- company is created (seedCompanyDefaults in server/src/accounts.ts).
--
-- A list that has rows already is left as it is, so calling it again changes nothing. The rows are the system's
-- (created_by is NULL). A subcategory starts with the settings of its category.
CREATE FUNCTION seed_company_defaults(p_company_id bigint) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  item   record;
  parent bigint;
BEGIN
  -- Two calls for one company run one after the other: the second finds the lists filled.
  PERFORM 1 FROM companies WHERE id = p_company_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'there is no company %', p_company_id USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM expense_categories WHERE company_id = p_company_id) THEN
    FOR item IN
      SELECT *
        FROM (VALUES
          ( 1, 'Топливо',             'Yoqilgʻi',              true,  true,  true,  true,  false, 'photo_or_video', true,  false, NULL::text,
               ARRAY['Дизель|Dizel', 'AdBlue|AdBlue']),
          ( 2, 'Ремонт',              'Taʼmirlash',            true,  true,  true,  true,  false, 'photo',          false, false, NULL,
               ARRAY['Двигатель|Dvigatel', 'Ходовая|Yurish qismi', 'Тормоза|Tormozlar', 'Электрика|Elektr jihozlari', 'Кузов и прицеп|Kuzov va tirkama']),
          ( 3, 'Шины',                'Shinalar',              true,  true,  true,  true,  false, 'photo',          false, false, NULL, ARRAY[]::text[]),
          ( 4, 'Масло и фильтры',     'Moy va filtrlar',       true,  true,  true,  true,  false, 'photo',          false, false, NULL, ARRAY[]::text[]),
          ( 5, 'Дорога и граница',    'Yoʻl va chegara',       true,  true,  true,  false, false, 'none',           false, false, NULL,
               ARRAY['Платные дороги|Pullik yoʻllar', 'Граница|Chegara', 'Стоянка|Avtoturargoh']),
          ( 6, 'Питание',             'Ovqatlanish',           true,  false, true,  false, false, 'none',           false, false, NULL, ARRAY[]::text[]),
          ( 7, 'Страховка',           'Sugʻurta',              false, true,  false, true,  false, 'none',           false, false, NULL, ARRAY[]::text[]),
          ( 8, 'Комиссия диспетчера', 'Dispetcher komissiyasi', true, true,  true,  false, false, 'none',           false, true,  NULL, ARRAY[]::text[]),
          ( 9, 'Штрафы',              'Jarimalar',             true,  true,  true,  true,  false, 'photo',          false, false, NULL, ARRAY[]::text[]),
          (10, 'Связь и офис',        'Aloqa va ofis',         false, true,  false, false, true,  'none',           false, false, NULL, ARRAY[]::text[]),
          -- Nobody picks the salary: the system writes it when a trip is confirmed.
          (11, 'Зарплата',            'Ish haqi',              false, false, true,  false, false, 'none',           false, false, 'salary', ARRAY[]::text[]),
          (12, 'Другое',              'Boshqa',                true,  true,  true,  true,  true,  'none',           false, false, 'other',  ARRAY[]::text[])
        ) AS v (position, name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck, scope_company, proof,
                has_fuel_fields, has_load_field, system_code, subcategories)
       ORDER BY position
    LOOP
      INSERT INTO expense_categories (company_id, name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck,
                                      scope_company, proof, has_fuel_fields, has_load_field, system_code)
      VALUES (p_company_id, item.name_ru, item.name_uz, item.allow_driver, item.allow_owner, item.scope_trip, item.scope_truck,
              item.scope_company, item.proof, item.has_fuel_fields, item.has_load_field, item.system_code)
      RETURNING id INTO parent;

      -- 'Russian name|Uzbek name', in the order of the list.
      INSERT INTO expense_categories (company_id, parent_id, name_ru, name_uz, allow_driver, allow_owner, scope_trip,
                                      scope_truck, scope_company, proof, has_fuel_fields, has_load_field)
      SELECT p_company_id, parent, split_part(sub.names, '|', 1), split_part(sub.names, '|', 2), item.allow_driver,
             item.allow_owner, item.scope_trip, item.scope_truck, item.scope_company, item.proof, item.has_fuel_fields,
             item.has_load_field
        FROM unnest(item.subcategories) WITH ORDINALITY AS sub (names, position)
       ORDER BY sub.position;
    END LOOP;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM income_types WHERE company_id = p_company_id) THEN
    INSERT INTO income_types (company_id, name_ru, name_uz) VALUES
      (p_company_id, 'Наличные',            'Naqd pul'),
      (p_company_id, 'Поступление на счёт', 'Hisob raqamiga tushum');
  END IF;
END;
$$;

-- The companies that were here before this migration (the one on the production server) get the set now.
SELECT seed_company_defaults(id) FROM companies ORDER BY id;
