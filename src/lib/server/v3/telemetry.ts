import type { Database } from 'bun:sqlite';

// Review-page usage, recorded so the page can be improved from how it is used.
// Local only. Events carry ids, section keys, choices, counts and timings; the
// page never sends subjects, senders or bodies, and details are size-capped.

const EVENT = /^[a-z][a-z_]{1,39}$/;
const MAX_EVENTS = 500, MAX_DETAIL = 2000, MAX_AGE = 3 * 86_400_000;

export interface UiEventInput { event: string; at: number; runId?: string | null; detail?: Record<string, unknown> | null }

/** Stores a batch from one page session; malformed events are dropped, not fatal. */
export function recordUiEvents(sqlite: Database, accountId: string, session: unknown, events: unknown, now = Date.now()): number {
  if (typeof session !== 'string' || !session || session.length > 64 || !Array.isArray(events)) return 0;
  const insert = sqlite.query('INSERT INTO v3_ui_events (id,account_id,session,run_id,event,detail,at) VALUES (?,?,?,?,?,?,?)');
  let stored = 0;
  sqlite.transaction(() => {
    for (const e of events.slice(0, MAX_EVENTS) as UiEventInput[]) {
      if (!e || typeof e.event !== 'string' || !EVENT.test(e.event) || typeof e.at !== 'number' || e.at < now - MAX_AGE || e.at > now + 60_000) continue;
      const detail = e.detail && typeof e.detail === 'object' ? JSON.stringify(e.detail) : null;
      if (detail && detail.length > MAX_DETAIL) continue;
      insert.run(crypto.randomUUID(), accountId, session, typeof e.runId === 'string' ? e.runId.slice(0, 64) : null, e.event, detail, Math.round(e.at));
      stored++;
    }
  })();
  return stored;
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};
const tally = (rows: { k: string | null; n: number }[]) => Object.fromEntries(rows.map((r) => [r.k ?? 'unknown', r.n]));

/** What `v3-report` shows about how the page was used since `since`. */
export function uiUsage(sqlite: Database, accountId: string, since: number) {
  const q = <T>(sql: string) => sqlite.query(sql).all(accountId, since) as T[];
  const sessions = q<{ session: string; start: number; end: number; events: number }>(
    'SELECT session, min(at) AS start, max(at) AS "end", count(*) AS events FROM v3_ui_events WHERE account_id = ? AND at >= ? GROUP BY session');
  const applies = q<{ open: number | null; ready: number | null }>(
    "SELECT json_extract(detail,'$.msSinceOpen') AS open, json_extract(detail,'$.msSinceRunEnd') AS ready FROM v3_ui_events WHERE account_id = ? AND at >= ? AND event = 'apply'");
  const keys: Record<string, number> = {};
  for (const row of q<{ detail: string }>("SELECT detail FROM v3_ui_events WHERE account_id = ? AND at >= ? AND event = 'pause' AND detail IS NOT NULL"))
    for (const [k, n] of Object.entries((JSON.parse(row.detail).keys ?? {}) as Record<string, number>)) keys[k] = (keys[k] ?? 0) + n;
  return {
    sessions: sessions.length,
    medianSessionMin: median(sessions.map((s) => Math.round((s.end - s.start) / 60_000))),
    applies: applies.length,
    medianOpenToApplyMin: median(applies.flatMap((a) => (a.open == null ? [] : [Math.round(a.open / 60_000)]))),
    /** Final decisions by the control that made them (reviews before telemetry show as unknown). */
    appliedVia: tally(q("SELECT via AS k, count(*) AS n FROM v3_reviews WHERE account_id = ? AND created_at >= ? GROUP BY via ORDER BY n DESC")),
    /** Draft choices on single rows, including ones later changed before Apply. */
    rowChoicesVia: tally(q("SELECT json_extract(detail,'$.via') AS k, count(*) AS n FROM v3_ui_events WHERE account_id = ? AND at >= ? AND event = 'decide' GROUP BY k ORDER BY n DESC")),
    rowChoicesChangingEarlierDraft: (q<{ n: number }>("SELECT count(*) AS n FROM v3_ui_events WHERE account_id = ? AND at >= ? AND event = 'decide' AND json_extract(detail,'$.changed') = 1")[0]?.n) ?? 0,
    bulkRowsByScope: tally(q("SELECT json_extract(detail,'$.via') AS k, sum(json_extract(detail,'$.n')) AS n FROM v3_ui_events WHERE account_id = ? AND at >= ? AND event = 'bulk' GROUP BY k ORDER BY n DESC")),
    checks: tally(q("SELECT CASE json_extract(detail,'$.auto') WHEN 1 THEN 'automatic' ELSE 'manual' END AS k, count(*) AS n FROM v3_ui_events WHERE account_id = ? AND at >= ? AND event = 'check' GROUP BY k")),
    reauth: tally(q("SELECT event || ':' || coalesce(json_extract(detail,'$.from'),'') AS k, count(*) AS n FROM v3_ui_events WHERE account_id = ? AND at >= ? AND event IN ('reauth_redirect','reauth_banner') GROUP BY k")),
    events: tally(q('SELECT event AS k, count(*) AS n FROM v3_ui_events WHERE account_id = ? AND at >= ? GROUP BY event ORDER BY n DESC')),
    rowOpensBySection: tally(q("SELECT json_extract(detail,'$.section') AS k, count(*) AS n FROM v3_ui_events WHERE account_id = ? AND at >= ? AND event = 'row_open' GROUP BY k ORDER BY n DESC")),
    panels: tally(q("SELECT json_extract(detail,'$.which') AS k, count(*) AS n FROM v3_ui_events WHERE account_id = ? AND at >= ? AND event = 'panel' GROUP BY k ORDER BY n DESC")),
    keys
  };
}
