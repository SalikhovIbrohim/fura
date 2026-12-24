-- The link a driver signs in by (docs/spec.md, section 32; docs/data-model.md, 3.2).
--
-- The admin adds a driver's card, and the card has a button that makes his link: an invite that names the card. Whoever
-- signs in by it becomes the driver of that card at once; nobody links a card to an account by hand.

ALTER TABLE invites
  ADD COLUMN driver_id bigint,
  ADD CONSTRAINT invites_driver_fkey FOREIGN KEY (company_id, driver_id) REFERENCES drivers (company_id, id),
  -- A card is a driver's: its link lets a person in as nothing else.
  ADD CONSTRAINT invites_driver_role_check CHECK (driver_id IS NULL OR role = 'driver');

-- One link of a card at a time: a new one takes the old one back, so an old message in a chat opens nothing.
CREATE UNIQUE INDEX invites_driver_open_key ON invites (company_id, driver_id) WHERE driver_id IS NOT NULL AND used_at IS NULL AND revoked_at IS NULL;
