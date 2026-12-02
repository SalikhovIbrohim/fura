-- Mirrors and notifications (tickets 14, 15 and 18): the queue of the mirrors gets a worker that sends it to the
-- company's Telegram group and to its Google sheet, and the owner is told privately of three events.
-- See docs/spec.md, section 13, and docs/data-model.md, 5.1 and 5.6.
--
-- Everything here applies on top of a database that holds real rows. The rows of `outbox_messages` that the earlier
-- tickets wrote (thousands of them, all "pending": nothing has ever sent them) are NOT changed by this file. What
-- becomes of them is decided by the server, not by the migration: while a channel is not configured for a company its
-- rows are marked "skipped" by the worker, and the moment a channel is configured marks whatever is still pending
-- from before as "skipped" too. So no old event ever floods a group or a sheet; the admin sends the skipped ones on
-- purpose, from a day he names.
--
-- The one exception is a database where somebody wrote into these columns by hand before there was anything to read
-- them (a group or a sheet named, a row of the queue marked "sent" or "failed"): this file then repairs just enough
-- for its own rules to hold, and says so where it does. A database nobody wrote into by hand is not touched.

-- ---------------------------------------------------------------------------------------------------------------
-- company_settings: the language of the mirrors, and what the bot found out about the group

ALTER TABLE company_settings
  -- The language the messages of the group and the rows of the sheet are written in.
  ADD COLUMN lang text NOT NULL DEFAULT 'ru' CONSTRAINT company_settings_lang_check CHECK (lang IN ('ru', 'uz')),
  -- Whether the group has topics: filled when the group is bound. Without topics everything goes to the main chat.
  ADD COLUMN telegram_group_is_forum boolean NOT NULL DEFAULT false,
  -- The topic of everything that names no truck (the cash desk, the expenses of the company, the payments of clients).
  ADD COLUMN telegram_cash_thread_id bigint;

-- The group and the sheet had columns since the first migration and no form that wrote them: whatever stands there
-- was typed by hand, and must not stop this file (the server would not start). What can be read is kept, what
-- cannot is taken away, and the admin names it again in the app. Nothing here touches a database where nobody typed
-- anything.
--   The sheet: the id out of the address of the spreadsheet, when that is what was typed.
UPDATE company_settings
   SET google_sheet_id = substring(google_sheet_id from '/spreadsheets/d/([A-Za-z0-9_-]{20,100})(?:[/?#]|$)')
 WHERE google_sheet_id IS NOT NULL AND google_sheet_id !~ '^[A-Za-z0-9_-]{20,100}$';
--   The group: a private chat is no group; and of two companies with one group the earlier company keeps it.
UPDATE company_settings SET telegram_group_id = NULL WHERE telegram_group_id >= 0;
UPDATE company_settings later
   SET telegram_group_id = NULL
 WHERE later.telegram_group_id IS NOT NULL
   AND EXISTS (SELECT 1 FROM company_settings earlier WHERE earlier.telegram_group_id = later.telegram_group_id AND earlier.company_id < later.company_id);

ALTER TABLE company_settings
  -- A group or a supergroup has an id below zero. A private chat (above zero) is never a mirror: the events of the
  -- company would go to one person.
  ADD CONSTRAINT company_settings_telegram_group_check CHECK (telegram_group_id IS NULL OR telegram_group_id < 0),
  -- The long id of the address of a spreadsheet, between /d/ and /edit.
  ADD CONSTRAINT company_settings_google_sheet_check CHECK (google_sheet_id IS NULL OR google_sheet_id ~ '^[A-Za-z0-9_-]{20,100}$');

-- One group mirrors one company: the topics of two companies in one group would be told apart by nobody.
CREATE UNIQUE INDEX company_settings_telegram_group_key ON company_settings (telegram_group_id) WHERE telegram_group_id IS NOT NULL;

-- ---------------------------------------------------------------------------------------------------------------
-- outbox_messages: what the worker needs

ALTER TABLE outbox_messages
  DROP CONSTRAINT outbox_messages_status_check,
  -- "skipped": the channel was not configured for the company when the row came up, or the row is older than the
  -- moment the channel was configured. Never sent by itself; the admin may send what was skipped since a day.
  ADD CONSTRAINT outbox_messages_status_check CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  -- The machine code of the last failure, or why the row was skipped ("not_configured", "before_configured").
  ADD COLUMN last_error text,
  -- When the channel took it.
  ADD COLUMN sent_at timestamptz;

-- The earlier schema let a row be "sent" or "failed", though nothing in Safar ever sent one. Should the deployed
-- database hold such a row all the same (marked by hand), it gets what the two rules below ask of it, so that they
-- can be added: the moment it was written stands in for the moment it was sent, and "unknown" for the reason.
UPDATE outbox_messages SET sent_at = created_at WHERE status = 'sent';
UPDATE outbox_messages SET last_error = 'unknown' WHERE status = 'failed';

-- A company whose group or sheet was named before this file (by hand, see above) has a channel that is configured
-- from the first turn of the worker on, without the moment of configuring that skips what waited: everything the
-- earlier tickets queued for it would go out at once. Skipped here, as that moment would have skipped it.
UPDATE outbox_messages o
   SET status = 'skipped', last_error = 'before_configured'
  FROM company_settings s
 WHERE s.company_id = o.company_id AND o.status = 'pending'
   AND ((o.channel = 'telegram' AND s.telegram_group_id IS NOT NULL) OR (o.channel = 'sheets' AND s.google_sheet_id IS NOT NULL));

ALTER TABLE outbox_messages
  ADD CONSTRAINT outbox_messages_sent_check CHECK ((status = 'sent') = (sent_at IS NOT NULL)),
  -- A row that is given up or skipped says why.
  ADD CONSTRAINT outbox_messages_reason_check CHECK (status NOT IN ('failed', 'skipped') OR last_error IS NOT NULL);

-- The head of each lane (a company and a channel): the worker sends the rows of a lane one after another, by id.
CREATE INDEX outbox_messages_lane_idx ON outbox_messages (company_id, channel, id) WHERE status = 'pending';
-- What the admin is shown: how many wait, failed or were skipped, and since when.
CREATE INDEX outbox_messages_open_idx ON outbox_messages (company_id, channel, status, created_at) WHERE status <> 'sent';
-- The last success of a channel.
CREATE INDEX outbox_messages_sent_idx ON outbox_messages (company_id, channel, sent_at) WHERE status = 'sent';

-- ---------------------------------------------------------------------------------------------------------------
-- notifications: what the bot tells an owner privately

-- One row per person and event. The subject depends on the kind: a trip its driver closed, the document after which
-- the wallet of a driver went below zero, a load a client has not paid in time. Written in the transaction of the
-- event (the overdue loads by the daily check) and delivered afterwards by the worker of the queue.
CREATE TABLE notifications (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id   bigint NOT NULL REFERENCES companies (id),
  -- Whom the bot writes to: a member of the company (an owner).
  user_id      bigint NOT NULL,
  kind         text NOT NULL CONSTRAINT notifications_kind_check CHECK (kind IN ('trip_closed', 'wallet_overdrawn', 'payment_overdue')),
  trip_id      bigint,
  document_id  uuid,
  load_id      uuid,
  -- The delivery. "failed" with the error "forbidden": the person has not started the bot, or has blocked it.
  status       text NOT NULL DEFAULT 'pending' CONSTRAINT notifications_status_check CHECK (status IN ('pending', 'sent', 'failed')),
  error        text,
  attempts     integer NOT NULL DEFAULT 0 CONSTRAINT notifications_attempts_check CHECK (attempts >= 0),
  -- Not before this moment.
  next_try_at  timestamptz NOT NULL DEFAULT now(),
  sent_at      timestamptz,
  -- The id of the message in the chat of the person with the bot.
  external_ref text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- Who did what the person is told of; NULL is the system (the daily check).
  created_by   bigint,
  CONSTRAINT notifications_user_fkey FOREIGN KEY (company_id, user_id) REFERENCES memberships (company_id, user_id),
  CONSTRAINT notifications_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  CONSTRAINT notifications_trip_fkey FOREIGN KEY (company_id, trip_id) REFERENCES trips (company_id, id),
  CONSTRAINT notifications_document_fkey FOREIGN KEY (company_id, document_id) REFERENCES documents (company_id, id),
  CONSTRAINT notifications_load_fkey FOREIGN KEY (company_id, load_id) REFERENCES loads (company_id, id),
  -- The subject of its kind, and no other.
  CONSTRAINT notifications_subject_check CHECK (CASE kind
    WHEN 'trip_closed' THEN trip_id IS NOT NULL AND document_id IS NULL AND load_id IS NULL
    WHEN 'wallet_overdrawn' THEN document_id IS NOT NULL AND trip_id IS NULL AND load_id IS NULL
    ELSE load_id IS NOT NULL AND trip_id IS NULL AND document_id IS NULL
  END),
  CONSTRAINT notifications_sent_check CHECK ((status = 'sent') = (sent_at IS NOT NULL)),
  CONSTRAINT notifications_error_check CHECK (status <> 'failed' OR error IS NOT NULL)
);

-- One event tells a person once.
CREATE UNIQUE INDEX notifications_trip_key ON notifications (company_id, user_id, trip_id) WHERE kind = 'trip_closed';
CREATE UNIQUE INDEX notifications_document_key ON notifications (company_id, user_id, document_id) WHERE kind = 'wallet_overdrawn';
CREATE UNIQUE INDEX notifications_load_key ON notifications (company_id, user_id, load_id) WHERE kind = 'payment_overdue';
-- What is due.
CREATE INDEX notifications_queue_idx ON notifications (next_try_at) WHERE status = 'pending';

-- ---------------------------------------------------------------------------------------------------------------
-- notification_settings: which of the three an owner wants

-- 1:1 with a membership, and optional: no row means all three are on.
CREATE TABLE notification_settings (
  company_id       bigint NOT NULL REFERENCES companies (id),
  user_id          bigint NOT NULL,
  trip_closed      boolean NOT NULL DEFAULT true,
  wallet_overdrawn boolean NOT NULL DEFAULT true,
  payment_overdue  boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       bigint,
  PRIMARY KEY (company_id, user_id),
  CONSTRAINT notification_settings_member_fkey FOREIGN KEY (company_id, user_id) REFERENCES memberships (company_id, user_id),
  CONSTRAINT notification_settings_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id)
);

CREATE TRIGGER notification_settings_audit
  AFTER INSERT OR UPDATE OR DELETE ON notification_settings
  FOR EACH ROW EXECUTE FUNCTION audit_row('user_id');
