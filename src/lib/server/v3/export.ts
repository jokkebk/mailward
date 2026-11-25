import type { Database } from 'bun:sqlite';
import { mkdirSync, renameSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import type { Assessment, Representation, ReviewItem } from '$lib/types/v3';
import { agreementOf, jevChoice, lunaChoice, parseSender, sectionOf } from '../../v3/review';
import { opinionOf } from './luna';
import { recentCommitments } from './commitments';

// Structured review state for downstream tools that must not see mail content.
// Per thread: ids, sections, proposals, decisions, Jev's probabilities, sender
// address and domain, signal kinds, Luna's verdict and a short subject. Never
// bodies, snippets, reasons or notes. Commitments from the owner's own sent mail
// (last 30 days) are included as paraphrases of at most 100 characters. Rewritten atomically after each run,
// follow-up, Apply and Undo.

export const EXPORT_SCHEMA = 'mailward.review-state/2';
export const SUBJECT_CHARS = 80;

export function exportPath(env: Record<string, string | undefined> = process.env): string {
  const dir = env.MAILWARD_EXPORT_DIR?.trim() || join(dirname(env.DATABASE_PATH || './data/emails.db'), 'export');
  return join(dir, 'review-state.json');
}

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);
const clip = (text: string, n: number) => { const chars = [...text]; return chars.length > n ? `${chars.slice(0, n - 1).join('')}…` : text; };

function jevOf(answers: Assessment | null) {
  if (!answers) return null;
  return {
    category: answers.category.choice, categoryP: answers.category.probabilities,
    attention: answers.attention.choice, attentionP: answers.attention.probabilities,
    retention: answers.retention.choice, retentionP: answers.retention.probabilities,
    urgency: answers.urgency.score, relevance: answers.relevance.score, gap: answers.gap.choice
  };
}

export function buildReviewExport(sqlite: Database, now = Date.now()) {
  const accounts = (sqlite.query('SELECT id FROM tokens ORDER BY id').all() as { id: string }[]).flatMap(({ id: account }) => {
    const run = sqlite.query("SELECT id, status, started_at, ended_at FROM runs WHERE account_id = ? AND scope = 'v3' ORDER BY started_at DESC LIMIT 1").get(account) as { id: string; status: string; started_at: number; ended_at: number | null } | null;
    if (!run) return [];
    const followUp = sqlite.query("SELECT status FROM run_steps WHERE run_id = ? AND stage = 'v3_follow_up' ORDER BY started_at DESC LIMIT 1").get(run.id) as { status: string } | null;
    const rows = sqlite.query(`SELECT a.id, a.thread_id, a.lane, a.status, a.proposed_action, a.final_action, a.assessment_source, a.deterministic_rule, a.representation, a.answers,
      r.kind AS review_kind, r.disposition AS review_disposition, r.final_disposition AS review_final_disposition, r.execution_status, r.created_at AS reviewed_at,
      x.status AS action_status, sg.signals, so.kind AS so_kind, so.verdict AS so_verdict, so.p AS so_p, so.threshold AS so_threshold, so.model AS so_model
      FROM v3_run_items i JOIN v3_assessments a ON a.id = i.assessment_id
      LEFT JOIN v3_reviews r ON r.assessment_id = a.id LEFT JOIN actions x ON x.id = r.action_id
      LEFT JOIN v3_signals sg ON sg.run_id = i.run_id AND sg.assessment_id = a.id
      LEFT JOIN v3_second_opinions so ON so.run_id = i.run_id AND so.assessment_id = a.id
      WHERE i.run_id = ? AND a.account_id = ? ORDER BY a.priority DESC, a.created_at DESC, a.id`).all(run.id, account) as any[];
    const threads = rows.map((row) => {
      const rep = JSON.parse(row.representation) as Representation;
      const address = parseSender(rep.messages[0]?.from ?? '').address.toLowerCase();
      const opinion = opinionOf({ ...row, so_note: null });
      const item = { ...row, answers: row.answers ? JSON.parse(row.answers) : null, second_opinion: opinion } as ReviewItem;
      const final = row.review_kind ? (row.review_kind === 'done' ? row.review_final_disposition ?? 'leave' : row.review_disposition) : null;
      return {
        threadId: row.thread_id,
        assessmentId: row.id,
        section: sectionOf(row as ReviewItem),
        lane: row.lane,
        source: row.assessment_source === 'rule' ? 'recipe' : 'jev',
        recipe: row.deterministic_rule ?? null,
        status: row.status,
        proposed: { action: row.proposed_action, finalAction: row.final_action },
        review: row.review_kind ? {
          kind: row.review_kind, disposition: row.review_disposition, finalDisposition: row.review_final_disposition ?? null,
          final, execution: row.action_status ?? row.execution_status, reviewedAt: iso(row.reviewed_at)
        } : null,
        jev: jevOf(item.answers),
        jevChoice: jevChoice(item),
        sender: { address, domain: address.split('@')[1] ?? '' },
        signals: (row.signals ? JSON.parse(row.signals) : []).map((s: { kind: string; count?: number }) => (s.count === undefined ? { kind: s.kind } : { kind: s.kind, count: s.count })),
        luna: opinion ? { verdict: opinion.verdict, p: opinion.p, confident: opinion.confident, choice: lunaChoice(item), model: opinion.model } : null,
        agreement: agreementOf(item),
        subject: clip(rep.messages[0]?.subject ?? '', SUBJECT_CHARS)
      };
    });
    return [{ account, run: { id: run.id, status: run.status, startedAt: iso(run.started_at), endedAt: iso(run.ended_at), followUp: followUp?.status ?? null }, threads,
      commitments: recentCommitments(sqlite, account, 30, now) }];
  });
  return { schema: EXPORT_SCHEMA, generatedAt: new Date(now).toISOString(), accounts };
}

/** Write the export atomically (temp file, then rename), readable by the owner only. Never throws. */
export function writeReviewExport(sqlite: Database, path = exportPath()): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(buildReviewExport(sqlite), null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
    return true;
  } catch (error) {
    console.warn(`Review export not written to ${path}: ${error instanceof Error ? error.message : error}`);
    return false;
  }
}
