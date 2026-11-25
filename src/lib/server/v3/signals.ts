import type { Database } from 'bun:sqlite';
import { existsSync, readFileSync, statSync } from 'fs';
import { dirname, join } from 'path';
import type { Representation, RelationshipSignal } from '$lib/types/v3';
import { parseSender } from '../../v3/review';
import { sentInThread, sentToCount } from './sent';

// Deterministic "is this someone you deal with?" evidence. No model, no extra
// Gmail calls: sent-mail history is indexed locally and the authentication
// verdict comes from headers the run already fetched.

export const MIN_SENT_TO = 2;
export const MIN_THREAD_TURNS = 2;

/** Google's own verdict, from the Authentication-Results header it adds at delivery. */
export interface AuthVerdict { dkimPass: string[]; spfPassMailFrom: string | null }

/**
 * Parse only Authentication-Results headers stamped by mx.google.com. Senders can
 * add their own copies of the header above Google's, so any other authserv-id is
 * ignored.
 */
export function parseAuthResults(values: string[]): AuthVerdict {
  const verdict: AuthVerdict = { dkimPass: [], spfPassMailFrom: null };
  for (const value of values) {
    const text = value.replace(/\s+/g, ' ').trim();
    if (!/^mx\.google\.com\s*;/i.test(text)) continue;
    for (const clause of text.split(';').slice(1).map((c) => c.trim())) {
      const dkim = clause.match(/^dkim=pass\b.*?\bheader\.(?:d=|i=[^@\s;]*@)([A-Za-z0-9.-]+)/i);
      if (dkim) verdict.dkimPass.push(dkim[1].toLowerCase());
      const spf = clause.match(/^spf=pass\b.*?\bsmtp\.mailfrom=(?:[^@\s;]*@)?([A-Za-z0-9.-]+)/i);
      if (spf) verdict.spfPassMailFrom = spf[1].toLowerCase();
    }
  }
  return verdict;
}

/** Raw Authentication-Results values from a Gmail message payload, for storing on the thread row. */
export function authHeadersOf(message: any): string[] {
  return (message?.payload?.headers ?? []).filter((h: any) => String(h.name).toLowerCase() === 'authentication-results').map((h: any) => String(h.value ?? ''));
}

const within = (domain: string, parent: string) => domain === parent || domain.endsWith(`.${parent}`);

/** True when Google verified mail as coming from `domain` (or a subdomain of it). */
export function authenticatedFor(verdict: AuthVerdict, domain: string): boolean {
  const d = domain.toLowerCase();
  return verdict.dkimPass.some((signed) => within(signed, d)) || (!!verdict.spfPassMailFrom && within(verdict.spfPassMailFrom, d));
}

// ── Context pack ────────────────────────────────────────────────────────────
// Optional JSON file maintained outside Mailward:
// { "contacts": [ { "address": "a@b.fi", "note": "…" }, { "domain": "b.fi", "note": "…" } ] }

export interface ContextContact { address?: string; domain?: string; note?: string }

export function contextPackPath(env: Record<string, string | undefined> = process.env): string {
  return env.MAILWARD_CONTEXT_PACK?.trim() || join(dirname(env.DATABASE_PATH || './data/emails.db'), 'context-pack.json');
}

let packCache: { path: string; mtime: number; contacts: ContextContact[] } | null = null;
/** Known contacts, or none when the file is missing or unreadable. Never throws. */
export function loadContextPack(path = contextPackPath()): ContextContact[] {
  try {
    if (!existsSync(path)) return [];
    const mtime = statSync(path).mtimeMs;
    if (packCache?.path === path && packCache.mtime === mtime) return packCache.contacts;
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    const contacts = (Array.isArray(raw?.contacts) ? raw.contacts : []).flatMap((c: any): ContextContact[] => {
      const address = typeof c?.address === 'string' ? c.address.trim().toLowerCase() : undefined;
      const domain = typeof c?.domain === 'string' ? c.domain.trim().toLowerCase().replace(/^@/, '') : undefined;
      const note = typeof c?.note === 'string' ? c.note.trim().slice(0, 60) : undefined;
      return address || domain ? [{ address, domain, note }] : [];
    });
    packCache = { path, mtime, contacts };
    return contacts;
  } catch (error) {
    console.warn(`Context pack ${path} could not be read: ${error instanceof Error ? error.message : error}`);
    return [];
  }
}

// ── Signals ─────────────────────────────────────────────────────────────────

export interface SignalInput { address: string; threadId: string; auth: AuthVerdict }
export interface SignalLookups { sentTo: (address: string) => number; threadTurns: (threadId: string) => number; contacts: ContextContact[] }

export function computeSignals(input: SignalInput, lookups: SignalLookups): RelationshipSignal[] {
  const signals: RelationshipSignal[] = [];
  const address = input.address.toLowerCase();
  const domain = address.split('@')[1] ?? '';
  const sent = address ? lookups.sentTo(address) : 0;
  if (sent >= MIN_SENT_TO) signals.push({ kind: 'sent_to', count: sent, text: `You've written to them ${sent}×` });
  const turns = lookups.threadTurns(input.threadId);
  if (turns >= MIN_THREAD_TURNS) signals.push({ kind: 'thread_turns', count: turns, text: `You've replied ${turns}× in this thread` });
  const byAddress = lookups.contacts.find((c) => c.address && c.address === address);
  if (byAddress) signals.push({ kind: 'known_contact', text: `Known contact${byAddress.note ? `: ${byAddress.note}` : ''}` });
  else if (domain) {
    // A domain entry alone is spoofable; it counts only when Google verified it.
    const byDomain = lookups.contacts.find((c) => !c.address && c.domain && within(domain, c.domain));
    if (byDomain && authenticatedFor(input.auth, byDomain.domain!)) signals.push({ kind: 'known_domain', text: `Verified ${byDomain.domain}${byDomain.note ? `: ${byDomain.note}` : ''}` });
  }
  return signals;
}

/** Signal lookups backed by the local sent-mail index and the context pack. */
export function signalLookups(sqlite: Database, accountId: string, contacts = loadContextPack()): SignalLookups {
  return { sentTo: (a) => sentToCount(sqlite, accountId, a), threadTurns: (t) => sentInThread(sqlite, accountId, t), contacts };
}

/** Store relationship signals for every row of the run; lookups are local SQLite reads. */
export function recordSignals(sqlite: Database, accountId: string, runId: string) {
  const rows = sqlite.query(`SELECT a.id, a.thread_id, a.representation, t.raw_headers FROM v3_run_items i JOIN v3_assessments a ON a.id = i.assessment_id
    LEFT JOIN threads t ON t.id = a.thread_id AND t.account_id = a.account_id WHERE i.run_id = ? AND a.account_id = ?`).all(runId, accountId) as { id: string; thread_id: string; representation: string; raw_headers: string | null }[];
  const lookups = signalLookups(sqlite, accountId);
  const insert = sqlite.query('INSERT OR REPLACE INTO v3_signals (run_id, assessment_id, signals, created_at) VALUES (?, ?, ?, ?)');
  sqlite.transaction(() => {
    for (const row of rows) {
      const from = (JSON.parse(row.representation) as Representation).messages[0]?.from ?? '';
      let headers: string[] = [];
      try { headers = row.raw_headers ? JSON.parse(row.raw_headers)['authentication-results'] ?? [] : []; } catch { /* debugging column; tolerate old values */ }
      const signals = computeSignals({ address: parseSender(from).address, threadId: row.thread_id, auth: parseAuthResults(headers) }, lookups);
      insert.run(runId, row.id, JSON.stringify(signals), Date.now());
    }
  })();
}
