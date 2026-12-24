-- One person who sets the program up tries every role from one phone: an admin may move himself to another role and
-- back (POST /api/me/role). The role is a real one, so what he sees and may do is what that role sees and may do; this
-- column is what lets him come back. It is taken away when somebody else changes his role or his access.
ALTER TABLE memberships ADD COLUMN may_switch_role boolean NOT NULL DEFAULT false;
