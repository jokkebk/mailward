-- Luna's second opinion per run row: a rescue check on the clearing pile
-- ('clearing': fine/check) or a handling suggestion for undecided rows ('decision').
CREATE TABLE v3_second_opinions (
 id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES tokens(id), run_id TEXT NOT NULL REFERENCES runs(id),
 assessment_id TEXT NOT NULL REFERENCES v3_assessments(id), kind TEXT NOT NULL, model TEXT NOT NULL,
 prompt_version INTEGER NOT NULL, verdict TEXT NOT NULL, p REAL NOT NULL, note TEXT,
 flagged INTEGER NOT NULL DEFAULT 0, threshold REAL, created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX idx_v3_second_opinions_run_row ON v3_second_opinions(run_id, assessment_id, kind);
--> statement-breakpoint
CREATE INDEX idx_v3_second_opinions_cache ON v3_second_opinions(assessment_id, kind, model, prompt_version);
