import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { addressesOf, sentInThread, sentToCount, syncSentMail, type SentGmail } from '../src/lib/server/v3/sent';
import { authenticatedFor, computeSignals, loadContextPack, parseAuthResults, recordSignals, type SignalLookups } from '../src/lib/server/v3/signals';
import { agreedLabel, buildSections, bulkChoiceOf, bulkLabel, lookCloser, rowTags } from '../src/lib/v3/review';
import type { ReviewItem } from '../src/lib/types/v3';

function database() {
  const sqlite = new Database(':memory:');
  migrate(drizzle(sqlite), { migrationsFolder: 'drizzle' });
  sqlite.query("INSERT INTO tokens (id,access_token,refresh_token,expires_at) VALUES ('me@example.test','x','y',1)").run();
  return sqlite;
}

/** Fake Gmail holding sent messages; counts header fetches. */
function fakeGmail(sent: { id: string; threadId: string; to: string; cc?: string; at: number }[]) {
  const calls = { list: [] as string[], get: 0 };
  const gmail: SentGmail = { users: { messages: {
    async list({ q }) { calls.list.push(q); const after = Number(q.match(/after:(\d+)/)?.[1] ?? 0) * 1000; return { data: { messages: sent.filter((m) => m.at > after).map((m) => ({ id: m.id, threadId: m.threadId })) } }; },
    async get({ id }) {
      calls.get++;
      const m = sent.find((x) => x.id === id)!;
      return { data: { id, threadId: m.threadId, internalDate: String(m.at), payload: { headers: [{ name: 'To', value: m.to }, ...(m.cc ? [{ name: 'Cc', value: m.cc }] : [])] } } };
    }
  } } };
  return { gmail, calls };
}

describe('sent-mail index', () => {
  test('parses bare addresses from recipient headers', () => {
    expect(addressesOf('"Lindqvist, Maria" <Maria@Northwind.test>, sam@yourteam.test, Team: a@b.test;')).toEqual(['maria@northwind.test', 'sam@yourteam.test', 'a@b.test']);
    expect(addressesOf(undefined)).toEqual([]);
  });

  test('backfill indexes recipients once; incremental sync fetches only new messages', async () => {
    const sqlite = database();
    const day = 86_400_000, now = Date.now();
    const sent = [
      { id: 's1', threadId: 't1', to: 'Maria <maria@northwind.test>', at: now - 300 * day },
      { id: 's2', threadId: 't1', to: 'maria@northwind.test', cc: 'sam@yourteam.test', at: now - 200 * day },
      { id: 's3', threadId: 't2', to: 'vendor@spam.test', at: now - 2 * day }
    ];
    const { gmail, calls } = fakeGmail(sent);
    expect(await syncSentMail(sqlite, gmail, 'me@example.test', { sinceMs: now - 730 * day })).toEqual({ listed: 3, added: 3, failed: 0 });
    expect(sentToCount(sqlite, 'me@example.test', 'MARIA@northwind.test')).toBe(2);
    expect(sentToCount(sqlite, 'me@example.test', 'vendor@spam.test')).toBe(1);
    expect(sentInThread(sqlite, 'me@example.test', 't1')).toBe(2);

    sent.push({ id: 's4', threadId: 't3', to: 'new@x.test', at: now - 1000 });
    calls.get = 0;
    expect(await syncSentMail(sqlite, gmail, 'me@example.test')).toEqual({ listed: 2, added: 1, failed: 0 });
    expect(calls.get).toBe(1);
    // The default cursor is the newest indexed message less a day of overlap.
    expect(calls.list.at(-1)).toBe(`in:sent after:${Math.floor((now - 2 * day - day) / 1000)}`);
  });
});

describe('authentication results', () => {
  const google = 'mx.google.com; dkim=pass header.i=@mail.northwind.test header.s=s1 header.b=abc; spf=pass (google.com: domain of bounce@northwind.test designates 1.2.3.4 as permitted sender) smtp.mailfrom=bounce@northwind.test; dmarc=pass header.from=northwind.test';

  test("reads Google's verdict and ignores copies stamped by anyone else", () => {
    expect(parseAuthResults([google])).toEqual({ dkimPass: ['mail.northwind.test'], spfPassMailFrom: 'northwind.test' });
    const forged = 'evil.test; dkim=pass header.d=northwind.test; spf=pass smtp.mailfrom=northwind.test';
    expect(parseAuthResults([forged])).toEqual({ dkimPass: [], spfPassMailFrom: null });
    expect(parseAuthResults(['mx.google.com; dkim=fail header.d=northwind.test; spf=softfail smtp.mailfrom=northwind.test'])).toEqual({ dkimPass: [], spfPassMailFrom: null });
  });

  test('a subdomain signature authenticates its parent domain, not a lookalike', () => {
    const verdict = parseAuthResults([google]);
    expect(authenticatedFor(verdict, 'northwind.test')).toBe(true);
    expect(authenticatedFor(verdict, 'wind.test')).toBe(false);
  });
});

describe('relationship signals', () => {
  const noAuth = { dkimPass: [], spfPassMailFrom: null };
  const lookups = (over: Partial<SignalLookups> = {}): SignalLookups => ({ sentTo: () => 0, threadTurns: () => 0, contacts: [], ...over });

  test('one message or one reply is not a relationship; two are', () => {
    expect(computeSignals({ address: 'a@x.test', threadId: 't', auth: noAuth }, lookups({ sentTo: () => 1, threadTurns: () => 1 }))).toEqual([]);
    expect(computeSignals({ address: 'a@x.test', threadId: 't', auth: noAuth }, lookups({ sentTo: () => 6, threadTurns: () => 2 })).map((s) => s.kind)).toEqual(['sent_to', 'thread_turns']);
  });

  test('a known address counts as is; a known domain only when Google verified it', () => {
    const contacts = [{ address: 'cfo@acme.test', note: 'board' }, { domain: 'northwind.test', note: 'customer' }];
    expect(computeSignals({ address: 'CFO@acme.test', threadId: 't', auth: noAuth }, lookups({ contacts }))[0].text).toBe('Known contact: board');
    expect(computeSignals({ address: 'x@northwind.test', threadId: 't', auth: noAuth }, lookups({ contacts }))).toEqual([]);
    const signed = { dkimPass: ['northwind.test'], spfPassMailFrom: null };
    expect(computeSignals({ address: 'x@mail.northwind.test', threadId: 't', auth: signed }, lookups({ contacts }))[0]).toMatchObject({ kind: 'known_domain', text: 'Verified northwind.test: customer' });
  });

  test('the context pack is optional and tolerates junk', () => {
    const dir = mkdtempSync(`${tmpdir()}/mw-pack-`);
    expect(loadContextPack(`${dir}/missing.json`)).toEqual([]);
    writeFileSync(`${dir}/bad.json`, '{nope');
    expect(loadContextPack(`${dir}/bad.json`)).toEqual([]);
    writeFileSync(`${dir}/pack.json`, JSON.stringify({ contacts: [{ address: ' A@B.test ' }, { domain: '@c.test', note: 'n' }, { other: 1 }] }));
    expect(loadContextPack(`${dir}/pack.json`)).toEqual([{ address: 'a@b.test', domain: undefined, note: undefined }, { address: undefined, domain: 'c.test', note: 'n' }]);
  });

  test('run rows get signals from the local index and stored headers', () => {
    const sqlite = database();
    const account = 'me@example.test';
    sqlite.query("INSERT INTO runs (id,account_id,started_at,scope,status) VALUES ('r',?,1,'v3','completed')").run(account);
    sqlite.query("INSERT INTO v3_policies (id,account_id,version_no,text,created_at) VALUES ('p',?,1,'x',1)").run(account);
    for (const [id, at] of [['s1', 1], ['s2', 2]] as const) {
      sqlite.query('INSERT INTO v3_sent_messages (account_id,message_id,thread_id,sent_at,synced_at) VALUES (?,?,?,?,?)').run(account, id, 'other', at, at);
      sqlite.query('INSERT INTO v3_sent_recipients VALUES (?,?,?)').run(account, id, 'maria@northwind.test');
    }
    const rep = (from: string) => JSON.stringify({ version: 3, threadId: 't', messageIds: ['m'], omittedUnread: 0, unavailable: [], messages: [{ from }] });
    sqlite.query(`INSERT INTO threads (id,account_id,"from",from_domain,received_at,synced_at,raw_headers) VALUES ('t',?,'x','x',1,1,'{}')`).run(account);
    for (const [id, from] of [['a1', 'Maria <maria@northwind.test>'], ['a2', 'Deals <deals@spam.test>']]) {
      sqlite.query(`INSERT INTO v3_assessments (id,account_id,thread_id,input_key,policy_id,rubric_version,model,representation,proposed_action,final_action,lane,reason,priority,status,created_at)
        VALUES (?,?,'t',?,'p',3,'m',?,'trash','trash','cleanup','',0,'ready',1)`).run(id, account, id, rep(from));
      sqlite.query('INSERT INTO v3_run_items VALUES (?,?)').run('r', id);
    }
    recordSignals(sqlite, account, 'r');
    const stored = Object.fromEntries((sqlite.query('SELECT assessment_id, signals FROM v3_signals').all() as any[]).map((r) => [r.assessment_id, JSON.parse(r.signals)]));
    expect(stored.a1).toEqual([{ kind: 'sent_to', count: 2, text: "You've written to them 2×" }]);
    expect(stored.a2).toEqual([]);
  });
});

describe('relationship signals on the review page', () => {
  let n = 0;
  const row = (over: Partial<ReviewItem>): ReviewItem => ({
    id: `c${++n}`, thread_id: `t${n}`, representation: { version: 3, threadId: `t${n}`, messageIds: [], omittedUnread: 0, historyNotFetched: true, unavailable: [], messages: [{ from: 'x@y.test', subject: 'S', date: '', body: '' } as any] },
    answers: null, proposed_action: 'trash', final_action: 'trash', lane: 'cleanup', reason: '', priority: 0, status: 'ready', error: null, created_at: 0,
    review_kind: null, review_disposition: null, review_action_id: null, execution_status: null, action_status: null, review_error: null, ...over
  });
  const signal = [{ kind: 'sent_to' as const, count: 4, text: "You've written to them 4×" }];

  test('count only on Jev-assessed mail headed out of the inbox; Trash all still takes them', () => {
    const flagged = row({ signals: signal });
    const plain = row({});
    const todo = row({ lane: 'needs_action', proposed_action: 'label_todo', signals: signal });
    const recipe = row({ assessment_source: 'rule', signals: signal });
    expect([flagged, plain, todo, recipe].map((r) => lookCloser(r))).toEqual([true, false, false, false]);
    expect([flagged, plain, todo, recipe].map((r) => bulkChoiceOf(r, true))).toEqual([null, 'trash', 'label_todo', 'trash']);
    expect(bulkChoiceOf(flagged, false)).toBe('trash');
    expect(rowTags(flagged, 'trash')[0]).toEqual({ text: 'Written to 4×', tone: 'warn', title: "You've written to them 4×" });
    expect(rowTags(todo, 'needs_action')).toEqual([]);
  });

  test('rows to look at lead Trash in their own group', () => {
    const answers = (category: string) => ({ category: { choice: category }, attention: { choice: 'none' }, urgency: { score: 0 }, relevance: { score: 0 } }) as any;
    const sales = row({ answers: answers('sales'), signals: signal });
    const noise = row({ answers: answers('notification'), priority: 9 });
    const trash = buildSections([noise, sales]).sections.find((s) => s.def.key === 'trash')!;
    expect(trash.groups!.map((g) => [g.key, g.bulk])).toEqual([['look', null], ['notification', 'trash']]);
    expect(trash.rows.map((r) => r.id)).toEqual([sales.id, noise.id]);
  });

  test('bulk labels', () => {
    expect(bulkLabel('trash', 5, false)).toBe('Trash remaining 5');
    expect(bulkLabel('archive', 3, true)).toBe('Archive all 3');
    expect(agreedLabel('trash', 25)).toBe('Trash 25 agreed');
    expect(agreedLabel('label_todo', 2)).toBe('Mark 2 agreed TODO');
    expect(agreedLabel(null, 3)).toBe('Accept 3 agreed');
  });
});
