import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { buildReviewExport, exportPath, writeReviewExport } from '../src/lib/server/v3/export';

function fixture() {
  const sqlite = new Database(':memory:');
  migrate(drizzle(sqlite), { migrationsFolder: 'drizzle' });
  sqlite.query("INSERT INTO tokens (id,access_token,refresh_token,expires_at) VALUES ('me@example.test','x','y',1)").run();
  sqlite.query("INSERT INTO v3_policies (id,account_id,version_no,text,created_at) VALUES ('p','me@example.test',1,'SECRET GUIDANCE',1)").run();
  sqlite.query("INSERT INTO runs (id,account_id,started_at,ended_at,scope,status) VALUES ('old','me@example.test',1,2,'v3','completed')").run();
  sqlite.query("INSERT INTO runs (id,account_id,started_at,ended_at,scope,status) VALUES ('r','me@example.test',10,20,'v3','completed')").run();
  const subject = 'Sopimuksen uusiminen – voitko vahvistaa paikkamäärän perjantaihin mennessä, kiitos jo etukäteen 🙏 ja hyvää viikonloppua';
  const rep = { version: 3, threadId: 't1', messageIds: ['m1'], omittedUnread: 0, unavailable: [], messages: [{ from: 'Maria Lindqvist <Maria@Northwind.test>', subject, body: 'SECRET BODY', links: [{ url: 'https://SECRET' }] }] };
  const p = (k: string[], c: string) => Object.fromEntries(k.map((x) => [x, x === c ? .9 : .1 / (k.length - 1)]));
  const answers = {
    category: { choice: 'conversation', probabilities: p(['sales','notification','newsletter','transaction','conversation','other'], 'conversation') },
    attention: { choice: 'none', probabilities: p(['act','read','glance','none','unclear'], 'none') },
    retention: { choice: 'disposable', probabilities: p(['keep','disposable','unclear'], 'disposable') },
    urgency: { score: 0.4 }, relevance: { score: 1.2 }, gap: { choice: 'sufficient' }
  };
  sqlite.query(`INSERT INTO v3_assessments (id,account_id,thread_id,input_key,policy_id,rubric_version,model,representation,answers,proposed_action,final_action,lane,reason,priority,status,created_at)
    VALUES ('a1','me@example.test','t1','k','p',3,'jev',?,?,'trash','trash','cleanup','SECRET REASON',1,'ready',1)`).run(JSON.stringify(rep), JSON.stringify(answers));
  sqlite.query("INSERT INTO v3_run_items VALUES ('r','a1')").run();
  sqlite.query(`INSERT INTO v3_signals VALUES ('r','a1',?,1)`).run(JSON.stringify([{ kind: 'sent_to', count: 4, text: 'SECRET signal text' }]));
  sqlite.query(`INSERT INTO v3_second_opinions (id,account_id,run_id,assessment_id,kind,model,prompt_version,verdict,p,note,flagged,threshold,created_at)
    VALUES ('o','me@example.test','r','a1','handling','gpt-6-luna',2,'read',.93,'SECRET NOTE',1,.6,1)`).run();
  sqlite.query(`INSERT INTO v3_reviews (id,account_id,assessment_id,run_id,actor,kind,disposition,final_disposition,chip,note,execution_status,created_at)
    VALUES ('v','me@example.test','a1','r','human','done','leave','archive','other_owner','SECRET REVIEW NOTE','applied',?)`).run(Date.parse('2026-11-25T08:00:00Z'));
  return sqlite;
}

describe('review-state export', () => {
  test('carries structure and decisions for the latest run, never content', () => {
    const data = buildReviewExport(fixture(), Date.parse('2026-11-25T09:00:00Z'));
    expect(JSON.stringify(data)).not.toContain('SECRET');
    expect(data).toMatchObject({ schema: 'mailward.review-state/2', generatedAt: '2026-11-25T09:00:00.000Z' });
    expect(data.accounts).toHaveLength(1);
    expect(data.accounts[0].run).toEqual({ id: 'r', status: 'completed', startedAt: '1970-01-01T00:00:00.010Z', endedAt: '1970-01-01T00:00:00.020Z', followUp: null });
    const [thread] = data.accounts[0].threads;
    expect(thread).toMatchObject({
      threadId: 't1', assessmentId: 'a1', section: 'trash', lane: 'cleanup', source: 'jev', recipe: null, status: 'ready',
      proposed: { action: 'trash', finalAction: 'trash' },
      review: { kind: 'done', disposition: 'leave', finalDisposition: 'archive', final: 'archive', execution: 'applied', reviewedAt: '2026-11-25T08:00:00.000Z' },
      jev: { category: 'conversation', attention: 'none', retention: 'disposable', urgency: 0.4, relevance: 1.2, gap: 'sufficient' },
      sender: { address: 'maria@northwind.test', domain: 'northwind.test' },
      signals: [{ kind: 'sent_to', count: 4 }],
      jevChoice: 'trash',
      luna: { verdict: 'read', p: .93, confident: true, choice: 'label_todo', model: 'gpt-6-luna' },
      agreement: 'conflict'
    });
    expect(thread.jev!.attentionP.none).toBe(.9);
    expect([...thread.subject]).toHaveLength(80);
    expect(thread.subject.endsWith('…')).toBe(true);
  });

  test('defaults next to the database and writes atomically, owner-readable only', () => {
    expect(exportPath({ DATABASE_PATH: './data/emails.db' })).toBe('data/export/review-state.json');
    expect(exportPath({ DATABASE_PATH: './data/emails.db', MAILWARD_EXPORT_DIR: '/x/y' })).toBe('/x/y/review-state.json');
    const dir = mkdtempSync(`${tmpdir()}/mw-export-`);
    const path = `${dir}/nested/review-state.json`;
    expect(writeReviewExport(fixture(), path)).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8')).schema).toBe('mailward.review-state/2');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(`${dir}/nested`)).toEqual(['review-state.json']);
  });
});
