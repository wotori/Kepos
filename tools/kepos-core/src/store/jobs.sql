CREATE TABLE IF NOT EXISTS owner_jobs(
  request TEXT PRIMARY KEY, data TEXT NOT NULL,
  chat TEXT AS (json_extract(data,'$.id')),
  branch TEXT AS (json_extract(data,'$.branch')),
  turn TEXT AS (json_extract(data,'$.turn'))
) STRICT;
CREATE TABLE IF NOT EXISTS owner_receipts(
  request TEXT PRIMARY KEY, chat TEXT NOT NULL, branch TEXT NOT NULL,
  turn TEXT, stamp INTEGER NOT NULL, paths TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS owner_job_chat ON owner_jobs(chat);
CREATE INDEX IF NOT EXISTS owner_receipt_chat ON owner_receipts(chat);
CREATE TRIGGER IF NOT EXISTS drop_owner_state AFTER DELETE ON chats BEGIN
  DELETE FROM owner_jobs WHERE chat=old.id;
  DELETE FROM owner_receipts WHERE chat=old.id;
END;
