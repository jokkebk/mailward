import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { unlinkSync } from 'fs';
import { recordUiEvents, uiUsage } from '../src/lib/server/v3/telemetry';

const path = `/tmp/mailward-v3-telemetry-${process.pid}-${Date.now()}.db`;
const sqlite = new Database(path);
migrate(drizzle(sqlite), { migrationsFolder: 'drizzle' });
sqlite.query("INSERT INTO tokens (id,access_token,refresh_token,expires_at) VALUES ('a','x','y',1)").run();
afterAll(() => { sqlite.close(); try { unlinkSync(path); } catch {} });

describe('review page telemetry', () => {
  const now = Date.now();
  test('stores well-formed events and drops malformed, stale or oversized ones', () => {
    const stored = recordUiEvents(sqlite, 'a', 's1', [
      { event: 'open', at: now - 600_000, detail: { auto: true } },
      { event: 'check', at: now - 590_000, detail: { auto: true } },
      { event: 'decide', at: now - 500_000, detail: { via: 'button', changed: false } },
      { event: 'decide', at: now - 400_000, detail: { via: 'key', changed: true } },
      { event: 'bulk', at: now - 300_000, detail: { via: 'all_agreed', n: 40 } },
      { event: 'pause', at: now - 200_000, detail: { keys: { j: 12, a: 1 } } },
      { event: 'apply', at: now - 120_000, detail: { msSinceOpen: 480_000 } },
      { event: 'Bad Name', at: now },
      { event: 'open', at: now - 10 * 86_400_000 },
      { event: 'note', at: now, detail: { text: 'x'.repeat(3000) } }
    ], now);
    expect(stored).toBe(7);
    expect(recordUiEvents(sqlite, 'a', '', [{ event: 'open', at: now }], now)).toBe(0);
    expect(recordUiEvents(sqlite, 'a', 's2', 'nope', now)).toBe(0);
  });

  test('summarizes sessions, controls, checks and keys for v3-report', () => {
    const usage = uiUsage(sqlite, 'a', now - 86_400_000);
    expect(usage.sessions).toBe(1);
    expect(usage.medianSessionMin).toBe(8);
    expect(usage.medianOpenToApplyMin).toBe(8);
    expect(usage.rowChoicesVia).toEqual({ button: 1, key: 1 });
    expect(usage.rowChoicesChangingEarlierDraft).toBe(1);
    expect(usage.bulkRowsByScope).toEqual({ all_agreed: 40 });
    expect(usage.checks).toEqual({ automatic: 1 });
    expect(usage.keys).toEqual({ j: 12, a: 1 });
  });
});
