-- The first screen of the owner and the card of a truck (docs/spec.md, section 27; docs/data-model.md, 5.2 and 5.5).
--
--   * trucks: the make, the year, the norm of diesel, the tank of the refrigerator, and through which day the insurance
--     and the inspection are good. Empty means the admin has not said it yet. The history of the days is audit_log's.
--   * trips.called_at: when the owner last got in touch with the driver: the silence is not reminded of for a day.
--   * expense_categories.is_repair: what the line "Repair" of the summary adds up. Set on a top category it takes its
--     subcategories in.

ALTER TABLE trucks
  ADD COLUMN make text CONSTRAINT trucks_make_check CHECK (btrim(make) <> '' AND length(make) <= 40),
  ADD COLUMN year integer CONSTRAINT trucks_year_check CHECK (year BETWEEN 1980 AND 2100),
  ADD COLUMN norm_l_100km integer CONSTRAINT trucks_norm_check CHECK (norm_l_100km BETWEEN 1 AND 200),
  ADD COLUMN fridge_tank_liters integer CONSTRAINT trucks_fridge_tank_check CHECK (fridge_tank_liters BETWEEN 1 AND 1000),
  ADD COLUMN insurance_until date,
  ADD COLUMN inspection_until date;

ALTER TABLE trips ADD COLUMN called_at timestamptz;

ALTER TABLE expense_categories ADD COLUMN is_repair boolean NOT NULL DEFAULT false;
-- The history is of what people change: this mark is the migration's.
ALTER TABLE expense_categories DISABLE TRIGGER expense_categories_audit;
UPDATE expense_categories SET is_repair = true WHERE parent_id IS NULL AND name_ru IN ('Ремонт', 'Шины', 'Масло и фильтры', 'Запчасти');
ALTER TABLE expense_categories ENABLE TRIGGER expense_categories_audit;

-- The first categories of a new company: as in migration 0004, with the repairs marked.
CREATE OR REPLACE FUNCTION seed_company_defaults(p_company_id bigint) RETURNS void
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
                                      scope_company, proof, has_fuel_fields, has_load_field, system_code, is_repair)
      VALUES (p_company_id, item.name_ru, item.name_uz, item.allow_driver, item.allow_owner, item.scope_trip, item.scope_truck,
              item.scope_company, item.proof, item.has_fuel_fields, item.has_load_field, item.system_code,
              item.name_ru IN ('Ремонт', 'Шины', 'Масло и фильтры'))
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
