-- Commitments the account holder made in their own sent mail, extracted from
-- the unquoted text once per message. Only the paraphrase is stored.
ALTER TABLE v3_sent_messages ADD COLUMN commitments_status TEXT;
--> statement-breakpoint
CREATE TABLE v3_commitments (
 id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES tokens(id), message_id TEXT NOT NULL, thread_id TEXT NOT NULL,
 sent_at INTEGER NOT NULL, text TEXT NOT NULL, due TEXT, model TEXT NOT NULL, prompt_version INTEGER NOT NULL, created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX idx_v3_commitments_account_sent ON v3_commitments(account_id, sent_at);
