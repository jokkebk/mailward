import type { Database } from 'bun:sqlite';

// Index of the account holder's own sent mail: who it went to and in which
// thread. Built once by `bun run v3-sent-sync`, then topped up by each run with
// one list call plus header fetches for the few new messages. Bodies are never
// stored; relationship signals become plain SQLite lookups.

/** Only the parts of the Gmail client this module calls, so tests can fake it. */
export interface SentGmail {
  users: {
    messages: {
      list(params: { userId: string; q: string; maxResults?: number; pageToken?: string }): Promise<{ data: { messages?: { id?: string | null; threadId?: string | null }[] | null; nextPageToken?: string | null } }>;
      get(params: { userId: string; id: string; format: 'metadata'; metadataHeaders: string[] }): Promise<{ data: { id?: string | null; threadId?: string | null; internalDate?: string | null; payload?: { headers?: { name?: string | null; value?: string | null }[] | null } | null } }>;
    };
  };
}

/** Lowercased bare addresses from a To/Cc/Bcc header; display names and groups are ignored. */
export function addressesOf(header: string | null | undefined): string[] {
  if (!header) return [];
  const found = header.match(/[A-Za-z0-9._%+'=-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [];
  return [...new Set(found.map((a) => a.toLowerCase()))];
}

export const DEFAULT_INCREMENTAL_DAYS = 30;

export interface SentSyncResult { listed: number; added: number; failed: number }

/**
 * Index sent messages newer than `sinceMs` (default: the newest indexed message,
 * less a day of overlap; 30 days back when nothing is indexed). Already indexed
 * messages are skipped without a fetch.
 */
export async function syncSentMail(sqlite: Database, gmail: SentGmail, accountId: string, options: { sinceMs?: number; maxMessages?: number; concurrency?: number } = {}): Promise<SentSyncResult> {
  const newest = (sqlite.query('SELECT MAX(sent_at) AS t FROM v3_sent_messages WHERE account_id = ?').get(accountId) as { t: number | null }).t;
  const since = options.sinceMs ?? (newest ? newest - 86_400_000 : Date.now() - DEFAULT_INCREMENTAL_DAYS * 86_400_000);
  const max = options.maxMessages ?? 500;
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const response = await gmail.users.messages.list({ userId: 'me', q: `in:sent after:${Math.floor(since / 1000)}`, maxResults: 500, pageToken });
    for (const m of response.data.messages ?? []) if (m.id) ids.push(m.id);
    pageToken = response.data.nextPageToken ?? undefined;
  } while (pageToken && ids.length < max);
  const known = sqlite.query('SELECT 1 FROM v3_sent_messages WHERE account_id = ? AND message_id = ?');
  const missing = ids.slice(0, max).filter((id) => !known.get(accountId, id));
  const insertMessage = sqlite.query('INSERT OR IGNORE INTO v3_sent_messages (account_id, message_id, thread_id, sent_at, synced_at) VALUES (?, ?, ?, ?, ?)');
  const insertRecipient = sqlite.query('INSERT OR IGNORE INTO v3_sent_recipients (account_id, message_id, address) VALUES (?, ?, ?)');
  let added = 0, failed = 0, next = 0;
  await Promise.all(Array.from({ length: Math.min(options.concurrency ?? 8, missing.length) }, async () => {
    while (next < missing.length) {
      const id = missing[next++];
      try {
        const { data } = await gmail.users.messages.get({ userId: 'me', id, format: 'metadata', metadataHeaders: ['To', 'Cc', 'Bcc'] });
        const headers = data.payload?.headers ?? [];
        const recipients = addressesOf(headers.filter((h) => /^(to|cc|bcc)$/i.test(h.name ?? '')).map((h) => h.value ?? '').join(', '));
        sqlite.transaction(() => {
          insertMessage.run(accountId, id, data.threadId ?? '', Number(data.internalDate) || Date.now(), Date.now());
          for (const address of recipients) insertRecipient.run(accountId, id, address);
        })();
        added++;
      } catch { failed++; }
    }
  }));
  return { listed: ids.length, added, failed };
}

/** How many indexed sent messages went to this address. */
export function sentToCount(sqlite: Database, accountId: string, address: string): number {
  return (sqlite.query('SELECT COUNT(*) AS n FROM v3_sent_recipients WHERE account_id = ? AND address = ?').get(accountId, address.toLowerCase()) as { n: number }).n;
}

/** How many indexed sent messages belong to this thread. */
export function sentInThread(sqlite: Database, accountId: string, threadId: string): number {
  return (sqlite.query('SELECT COUNT(*) AS n FROM v3_sent_messages WHERE account_id = ? AND thread_id = ?').get(accountId, threadId) as { n: number }).n;
}
