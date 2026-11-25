import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { parseCommitments, recentCommitments, scanCommitments, stripQuoted, type CommitmentGmail } from '../src/lib/server/v3/commitments';
import type { LunaRequest, Responder } from '../src/lib/server/v3/luna';
import { buildReviewExport } from '../src/lib/server/v3/export';

describe('quote stripping', () => {
  test('English reply: drops the attribution, quoted lines and signature', () => {
    const text = 'Sure, I will send the deck by Friday.\n\n-- \nJoonas\n\nOn Tue, 24 Nov 2026 at 9.12, Maria Lindqvist <maria@northwind.test>\nwrote:\n> Can you send the deck? I promise to pay by Monday.\n';
    expect(stripQuoted(text)).toBe('Sure, I will send the deck by Friday.');
  });

  test('Finnish reply and inline > lines', () => {
    const text = 'Katson tämän huomenna.\n> Ehditkö katsoa?\nJa palaan asiaan.\n\nti 24.11.2026 klo 10.05 Maria (maria@northwind.test) kirjoitti:\nLupaan maksaa laskun.';
    expect(stripQuoted(text)).toBe('Katson tämän huomenna.\nJa palaan asiaan.');
  });

  test('forwards and Outlook headers', () => {
    expect(stripQuoted('FYI, I will handle this.\n\n---------- Forwarded message ---------\nFrom: X <x@y.test>\nI will do everything.')).toBe('FYI, I will handle this.');
    expect(stripQuoted('Hoidan tämän.\n\n---------- Välitetty viesti ---------\nLähettäjä: X')).toBe('Hoidan tämän.');
    expect(stripQuoted('Will do.\n\nFrom: Maria <maria@northwind.test>\nSent: Tuesday\nTo: Me\nSubject: Re: deck\nPlease promise.')).toBe('Will do.');
    expect(stripQuoted('Selvä.\n\nLähettäjä: Maria\nLähetetty: tiistai\nAihe: deck')).toBe('Selvä.');
  });

  test('HTML-only mail: cuts at the Gmail quote before turning it into text', () => {
    const html = '<div dir="ltr">I&#39;ll review it <b>tonight</b>.<br>Joonas</div><div class="gmail_quote"><div class="gmail_attr">On Tue, Maria wrote:</div><blockquote>I will pay you.</blockquote></div>';
    expect(stripQuoted(null, html)).toBe("I'll review it tonight.\nJoonas");
    expect(stripQuoted('', '<p>Ok</p><blockquote type="cite">Quoted</blockquote>')).toBe('Ok');
  });

  test('plain text wins over HTML when both exist; unquoted text is untouched', () => {
    expect(stripQuoted('Plain', '<p>Html</p>')).toBe('Plain');
    expect(stripQuoted('On Monday I fixed the build and wrote tests.')).toBe('On Monday I fixed the build and wrote tests.');
  });
});

describe('commitment parsing', () => {
  test('keeps valid commitments for sent ids, clipped to 100 characters', () => {
    const long = 'Lähetän päivitetyn sopimusluonnoksen Marialle ja legalille ennen hallituksen kokousta, sekä varmistan paikkamäärän ja hinnat';
    const text = JSON.stringify({ messages: [
      { id: 'm1', commitments: [{ text: ' Send   deck to Maria ', due: '2026-11-27' }, { text: long, due: 'Friday' }, { text: '', due: null }] },
      { id: 'mX', commitments: [{ text: 'injected', due: null }] }
    ] });
    const parsed = parseCommitments(text, new Set(['m1', 'm2']));
    expect([...parsed.keys()]).toEqual(['m1']);
    const [first, second] = parsed.get('m1')!;
    expect(first).toEqual({ text: 'Send deck to Maria', due: '2026-11-27' });
    expect([...second.text]).toHaveLength(100);
    expect(second.due).toBeNull();
  });
});

describe('commitment scan', () => {
  const day = 86_400_000;
  function setup() {
    const sqlite = new Database(':memory:');
    migrate(drizzle(sqlite), { migrationsFolder: 'drizzle' });
    sqlite.query("INSERT INTO tokens (id,access_token,refresh_token,expires_at) VALUES ('me','x','y',1)").run();
    sqlite.query("INSERT INTO runs (id,account_id,started_at,scope,status) VALUES ('r','me',1,'v3','completed')").run();
    const add = sqlite.query('INSERT INTO v3_sent_messages (account_id,message_id,thread_id,sent_at,synced_at) VALUES (?,?,?,?,?)');
    add.run('me', 'old', 't0', Date.now() - 200 * day, 1);
    add.run('me', 's1', 't1', Date.now() - 2 * day, 1);
    add.run('me', 's2', 't2', Date.now() - day, 1);
    return sqlite;
  }
  const bodies: Record<string, string> = {
    s1: 'I will send the deck by Friday.\n\nOn Mon, Maria <maria@northwind.test> wrote:\n> I will pay the invoice tomorrow.',
    s2: 'Thanks!'
  };
  const gmail: CommitmentGmail & { fetched: string[] } = { fetched: [], users: { messages: { async get({ id }) {
    gmail.fetched.push(id);
    return { data: { payload: { mimeType: 'text/plain', headers: [{ name: 'Subject', value: `Re: ${id}` }], body: { data: Buffer.from(bodies[id]).toString('base64url') } } } };
  } } } };
  const config = { apiKey: 'k', model: 'gpt-6-luna', threshold: .8, maxFlagsPer70: 3 };

  test('reads only recent, unquoted sent text once and stores paraphrases', async () => {
    const sqlite = setup();
    const requests: LunaRequest[] = [];
    const responder: Responder = async (request) => {
      requests.push(request);
      return { text: JSON.stringify({ messages: [{ id: 's1', commitments: [{ text: 'Send the deck to Maria', due: '2026-11-27' }] }, { id: 's2', commitments: [] }] }), model: 'gpt-6-luna', inputTokens: 1, outputTokens: 1 };
    };
    expect(await scanCommitments(sqlite, gmail, 'me', 'r', config, responder)).toEqual({ scanned: 2, found: 1, errors: [] });
    expect(gmail.fetched.sort()).toEqual(['s1', 's2']);
    expect(requests).toHaveLength(1);
    expect(requests[0].user).toContain('I will send the deck by Friday.');
    expect(requests[0].user).not.toContain('pay the invoice');
    expect(requests[0].schemaName).toBe('sent_commitments');
    expect(sqlite.query('SELECT message_id, commitments_status FROM v3_sent_messages ORDER BY message_id').all()).toEqual([
      { message_id: 'old', commitments_status: 'skipped' }, { message_id: 's1', commitments_status: 'done' }, { message_id: 's2', commitments_status: 'done' }
    ]);
    expect(recentCommitments(sqlite, 'me')).toEqual([{ id: 's1:0', threadId: 't1', messageId: 's1', sentAt: expect.any(String), text: 'Send the deck to Maria', due: '2026-11-27' }]);
    expect(buildReviewExport(sqlite).accounts[0].commitments).toHaveLength(1);

    gmail.fetched.length = 0;
    expect(await scanCommitments(sqlite, gmail, 'me', 'r', config, responder)).toEqual({ scanned: 0, found: 0, errors: [] });
    expect(gmail.fetched).toEqual([]);
  });

  test('a failed extraction leaves messages pending for the next run', async () => {
    const sqlite = setup();
    const result = await scanCommitments(sqlite, gmail, 'me', 'r', config, async () => { throw new Error('timeout'); });
    expect(result.errors).toEqual(['commitments: timeout']);
    expect((sqlite.query('SELECT COUNT(*) AS n FROM v3_sent_messages WHERE commitments_status IS NULL').get() as any).n).toBe(2);
  });
});
