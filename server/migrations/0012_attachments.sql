-- Proofs of expenses (ticket 12): the files a driver sends to the bot, and the updates of Telegram already handled.
-- See docs/spec.md, section 9, and docs/data-model.md, 5.6.
--
-- A proof is a photo, a video or a video note that stays in Telegram: the table keeps its file_id (what the bot
-- forwards and downloads it by) and never the bytes. A file hangs on the EXPENSE, not on a document of the journal:
-- a correction writes a new document and the files stay where they are.
--
-- Everything here applies on top of a database that holds real rows: no row of an existing table is changed.

-- ---------------------------------------------------------------------------------------------------------------
-- attachments

CREATE TABLE attachments (
  id                      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id              bigint NOT NULL REFERENCES companies (id),
  -- N:1: an expense may have several files.
  expense_id              uuid NOT NULL,
  kind                    text NOT NULL CONSTRAINT attachments_kind_check CHECK (kind IN ('photo', 'video', 'video_note')),
  -- How the file came: sent to the bot in the chat, or picked in the form of the expense and forwarded by the server
  -- to the driver's own chat with the bot. A photo from the form may be an old one from the gallery; the owner is told which it is.
  source                  text NOT NULL DEFAULT 'chat' CONSTRAINT attachments_source_check CHECK (source IN ('chat', 'form')),
  -- The SHA-256 of the bytes of a photo picked in the form, in hex: the form sends the bytes themselves, and Telegram
  -- names every upload anew, so the same picture sent twice (a double tap, a request sent again after its answer was
  -- lost) would be two files. With this it is one, and one picture does not prove two expenses. A file of the chat
  -- has none: its bytes never pass through the server.
  content_sha256          text CONSTRAINT attachments_content_sha256_check CHECK (content_sha256 IS NULL OR content_sha256 ~ '^[0-9a-f]{64}$'),
  -- What the bot sends and downloads the file by. It is the bot's own name for the file and may differ from message to message.
  telegram_file_id        text NOT NULL CONSTRAINT attachments_file_id_check CHECK (telegram_file_id <> ''),
  -- The same for every copy of one file, whoever asks: one file cannot prove two expenses.
  telegram_file_unique_id text NOT NULL CONSTRAINT attachments_file_unique_id_check CHECK (telegram_file_unique_id <> ''),
  -- As Telegram said it; it does not always say.
  size_bytes              bigint CONSTRAINT attachments_size_check CHECK (size_bytes IS NULL OR size_bytes >= 0),
  -- Of a video and a video note.
  duration_seconds        integer CONSTRAINT attachments_duration_check CHECK (duration_seconds IS NULL OR duration_seconds >= 0),
  -- For a copy outside Telegram, should one ever be made. Not used now.
  storage_path            text,
  -- The message that carried the file: the chat of the driver with the bot, and the message in it.
  telegram_chat_id        bigint NOT NULL,
  telegram_message_id     bigint NOT NULL,
  -- The album the message was part of: its other files go to the same expense.
  telegram_media_group_id text,
  -- Who sent it: a member of the company (the driver of the expense).
  sent_by                 bigint NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  -- What the queue of the mirrors references.
  CONSTRAINT attachments_company_id_key UNIQUE (company_id, id),
  CONSTRAINT attachments_file_key UNIQUE (company_id, telegram_file_unique_id),
  CONSTRAINT attachments_content_key UNIQUE (company_id, content_sha256),
  -- The bytes are known exactly when they came through the form.
  CONSTRAINT attachments_content_source_check CHECK ((source = 'form') = (content_sha256 IS NOT NULL)),
  CONSTRAINT attachments_expense_fkey FOREIGN KEY (company_id, expense_id) REFERENCES expenses (company_id, id),
  CONSTRAINT attachments_sent_by_fkey FOREIGN KEY (company_id, sent_by) REFERENCES memberships (company_id, user_id)
);

-- The files of an expense.
CREATE INDEX attachments_expense_idx ON attachments (expense_id);
-- The album a file is part of.
CREATE INDEX attachments_media_group_idx ON attachments (telegram_chat_id, telegram_media_group_id) WHERE telegram_media_group_id IS NOT NULL;

-- A file that was taken stays taken, and stays what it was: nothing of what identifies it changes (only the place of
-- a copy, storage_path, may be filled in later), and it is never deleted.
CREATE FUNCTION attachments_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'attachment %: attachments are never deleted', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'attachments_immutable';
  END IF;
  IF NEW.id <> OLD.id OR NEW.company_id <> OLD.company_id OR NEW.expense_id <> OLD.expense_id OR NEW.kind <> OLD.kind
     OR NEW.source <> OLD.source OR NEW.content_sha256 IS DISTINCT FROM OLD.content_sha256
     OR NEW.telegram_file_id <> OLD.telegram_file_id OR NEW.telegram_file_unique_id <> OLD.telegram_file_unique_id
     OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes OR NEW.duration_seconds IS DISTINCT FROM OLD.duration_seconds
     OR NEW.telegram_chat_id <> OLD.telegram_chat_id OR NEW.telegram_message_id <> OLD.telegram_message_id
     OR NEW.telegram_media_group_id IS DISTINCT FROM OLD.telegram_media_group_id
     OR NEW.sent_by <> OLD.sent_by OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'attachment %: what identifies a file does not change', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'attachments_fixed';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER attachments_guard
  BEFORE UPDATE OR DELETE ON attachments
  FOR EACH ROW EXECUTE FUNCTION attachments_guard();

CREATE TRIGGER attachments_no_truncate
  BEFORE TRUNCATE ON attachments
  FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();

CREATE TRIGGER attachments_audit
  AFTER INSERT OR UPDATE OR DELETE ON attachments
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');

-- ---------------------------------------------------------------------------------------------------------------
-- outbox_messages: the attachments are here, so the temporary guard goes and the reference comes.

-- A file goes to the mirrors as the event "proof_added" of the document its expense points at: the event names the
-- attachment and the document, and no other event names an attachment (outbox_messages_attachment_check, from 0006).
ALTER TABLE outbox_messages
  DROP CONSTRAINT outbox_messages_no_attachments_yet,
  ADD CONSTRAINT outbox_messages_attachment_fkey FOREIGN KEY (company_id, attachment_id) REFERENCES attachments (company_id, id),
  ADD CONSTRAINT outbox_messages_attachment_document_check CHECK (attachment_id IS NULL OR document_id IS NOT NULL),
  ADD CONSTRAINT outbox_messages_proof_attachment_check CHECK (event <> 'proof_added' OR attachment_id IS NOT NULL);

-- ---------------------------------------------------------------------------------------------------------------
-- telegram_updates: the updates of the bot that were handled.

-- Telegram delivers an update again when the answer to the first delivery was lost. The id of every update that was
-- handled is kept, in the transaction that handled it, and an update whose id is here is answered and not looked at
-- again. The table is global, like `users`: the bot is one for the installation, and an update belongs to no company
-- until it is read. A row is two numbers and is never deleted.
CREATE TABLE telegram_updates (
  update_id   bigint PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);

-- An update that was handled stays handled: a row is never changed or taken away, or the update it stands for could
-- be handled a second time.
CREATE FUNCTION telegram_updates_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'update %: the updates of the bot that were handled are never changed or deleted', OLD.update_id
    USING ERRCODE = 'check_violation', CONSTRAINT = 'telegram_updates_immutable';
END;
$$;

CREATE TRIGGER telegram_updates_guard
  BEFORE UPDATE OR DELETE ON telegram_updates
  FOR EACH ROW EXECUTE FUNCTION telegram_updates_guard();

CREATE TRIGGER telegram_updates_no_truncate
  BEFORE TRUNCATE ON telegram_updates
  FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();
