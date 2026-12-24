-- The comment of the owner on money he takes out of the business or puts into it (docs/spec.md, section 29;
-- docs/data-model.md, 5.4). It is written with the document and, like the rest of a document, never changed: the
-- trigger documents_immutable compares the whole row. A dividend and a contribution alone carry one: every other
-- kind has a form of its own that says what it was.

ALTER TABLE documents ADD COLUMN note text;
ALTER TABLE documents
  ADD CONSTRAINT documents_note_check CHECK (btrim(note) <> '' AND length(note) <= 200),
  ADD CONSTRAINT documents_note_kind_check CHECK (note IS NULL OR kind IN ('owner_contribution', 'owner_withdrawal'));
