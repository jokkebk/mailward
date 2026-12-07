-- How the review page was used, for improving it: which control made each
-- decision, and page events such as checks, row opens and sign-in redirects.
-- Local only, and never mail content: ids, section keys, counts and timings.
ALTER TABLE v3_reviews ADD COLUMN via TEXT;
--> statement-breakpoint
CREATE TABLE v3_ui_events (
 id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES tokens(id), session TEXT NOT NULL, run_id TEXT,
 event TEXT NOT NULL, detail TEXT, at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX idx_v3_ui_events_account_at ON v3_ui_events(account_id, at);
