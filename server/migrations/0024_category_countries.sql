-- What a driver spends on depends on the country he is in (docs/spec.md, section 22; docs/data-model.md, 5.2 and 5.5).
--
--   * expense_categories.countries: where the category is offered to a driver; empty means everywhere, so every
--     category that exists stays as it was until the admin says otherwise.
--   * expense_categories.note_required: the driver must say what for ("the border").
--   * expenses.country, expenses.note: where he was and what he wrote.

ALTER TABLE expense_categories
  ADD COLUMN countries text[] NOT NULL DEFAULT '{}'
    CONSTRAINT expense_categories_countries_check CHECK (countries <@ ARRAY['uz', 'kz', 'ru', 'by', 'cn'] AND array_position(countries, NULL) IS NULL),
  ADD COLUMN note_required boolean NOT NULL DEFAULT false;

ALTER TABLE expenses
  ADD COLUMN country text CONSTRAINT expenses_country_check CHECK (country IN ('uz', 'kz', 'ru', 'by', 'cn')),
  ADD COLUMN note text CONSTRAINT expenses_note_check CHECK (btrim(note) <> '' AND length(note) <= 200);
