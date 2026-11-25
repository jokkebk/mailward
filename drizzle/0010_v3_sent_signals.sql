-- Sent-mail index: recipients and threads of the account holder's own mail,
-- built once by backfill and topped up each run. No bodies are stored.
CREATE TABLE v3_sent_messages (
 account_id TEXT NOT NULL REFERENCES tokens(id), message_id TEXT NOT NULL, thread_id TEXT NOT NULL,
 sent_at INTEGER NOT NULL, synced_at INTEGER NOT NULL, PRIMARY KEY (account_id, message_id)
);
--> statement-breakpoint
CREATE INDEX idx_v3_sent_messages_thread ON v3_sent_messages(account_id, thread_id);
--> statement-breakpoint
CREATE INDEX idx_v3_sent_messages_sent_at ON v3_sent_messages(account_id, sent_at);
--> statement-breakpoint
CREATE TABLE v3_sent_recipients (
 account_id TEXT NOT NULL REFERENCES tokens(id), message_id TEXT NOT NULL, address TEXT NOT NULL,
 PRIMARY KEY (account_id, message_id, address)
);
--> statement-breakpoint
CREATE INDEX idx_v3_sent_recipients_address ON v3_sent_recipients(account_id, address);
--> statement-breakpoint
-- Relationship signals per run row; history changes between runs, so they are not cached on the assessment.
CREATE TABLE v3_signals (
 run_id TEXT NOT NULL REFERENCES runs(id), assessment_id TEXT NOT NULL REFERENCES v3_assessments(id),
 signals TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (run_id, assessment_id)
);
