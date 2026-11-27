-- Invite links: a person joins a company by a personal one-time link, nobody types a Telegram id.
-- See docs/data-model.md, sections 1 and 5.1.
--
-- An invite names who is expected (the name and the role the membership will get) and carries a secret code that
-- travels in the link. It is used once: the sign-in that presents it creates the membership and marks the invite.
-- Nothing is deleted: an invite that is not wanted any more is revoked, one that nobody opened simply runs out.

CREATE TABLE invites (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id bigint NOT NULL REFERENCES companies (id),
  -- The secret of the link: base64url of at least 16 random bytes. Telegram allows at most 64 such characters in
  -- a "startapp" parameter.
  code       text NOT NULL UNIQUE CHECK (code ~ '^[A-Za-z0-9_-]{22,64}$'),
  -- What the membership will be called and may do in this company.
  name       text NOT NULL CHECK (btrim(name) <> ''),
  role       text NOT NULL CHECK (role IN ('admin', 'owner', 'driver', 'office')),
  -- Who invited; NULL is the system (the admin command line).
  created_by bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  -- Filled together, by the sign-in that used the invite: when, and the membership it created or gave back.
  used_at    timestamptz,
  used_by    bigint,
  revoked_at timestamptz,
  revoked_by bigint,
  -- A parent with a surrogate id inside a company (rule 2 of section 1).
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  FOREIGN KEY (company_id, used_by) REFERENCES memberships (company_id, user_id),
  FOREIGN KEY (company_id, revoked_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT invites_used_pair_check CHECK ((used_at IS NULL) = (used_by IS NULL)),
  -- Used or revoked, never both: a used invite cannot be taken back, a revoked one cannot be used.
  CONSTRAINT invites_used_or_revoked_check CHECK (NOT (used_at IS NOT NULL AND revoked_at IS NOT NULL))
);

-- The admin's list: the invites of a company, newest first.
CREATE INDEX invites_company_idx ON invites (company_id, created_at DESC, id DESC);

CREATE TRIGGER invites_audit
  AFTER INSERT OR UPDATE OR DELETE ON invites
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');
