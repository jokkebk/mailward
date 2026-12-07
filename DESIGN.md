# Mailward 3.0

Mailward assesses unread Gmail threads, proposes handling, and waits for explicit
review before changing Gmail. The daily flow is fetch → bounded representation →
assessment → handling proposal → review → reversible execution.

## Assessment

`src/lib/server/v3/service.ts` owns runs, cached assessments, content inspection,
review validation, execution, and undo. SvelteKit's `/api/v3/` handlers adapt that
service for the review page at `/`; `/v3` redirects to `/`.

A run scans unread inbox messages from the last 30 days, with a default limit of
250 threads and a maximum of 250. New snapshots fetch full content for up to four
unread messages per thread. The deterministic representation keeps headers,
bounded body text, meaningful links, calendar details, and explicit flags for
clipping, omitted unread messages, unread attachments, and unavailable content.
It does not fetch conversation history for assessment. Human inspection can load
the full conversation on demand, with sanitized HTML in a sandboxed frame.

Recipes run before Jev. A recipe is a JSON object of metadata conditions
(sender, subject, body, labels, calendar facts, thread counts…) plus a handling
target: Trash, Archive, or TODO, optionally via Show before clearing. One generic
handler in `recipes.ts` evaluates them; the first active recipe in list order
wins. By default every unread message must match and incomplete content falls
through. Matches remain reviewable and form a collapsed group on the review page.
The mechanism is deliberately flexible: what is safe enough to skip Jev is the
author's call, and settings show what each recipe matched in recent stored mail,
how those threads were reviewed, and where recipes overlap. The calendar-response
recipe relies on the representation's `responseOnly` fact, so human notes, other
messages and documents fall through to Jev.

Jev answers six typed questions: category, attention, retention, urgency,
relevance, and evidence gap. Each request assesses one thread with all six
questions and the compact policy, using `TYPESAFE_API_KEY` and the pinned
`jev-1.13.0` model at `https://api.typesafe.ai/v1/systemone`; up to four requests
run concurrently. Thread isolation avoids cross-thread interference: in batched
calls, one thread's evidence was seen to shift another thread's answers.

Assessments preserve distributions and the exact representation. Cache identity
includes input, policy, rubric, model, and relevant date context. Representation
reuse avoids repeated body fetches. Missing or malformed answers stay unresolved
and can be retried. Failed calls do not erase successful rows.

## Handling and review

The deterministic resolver separates current attention from eventual retention:

- Action or reply becomes **Needs action**, proposed as TODO.
- Worthwhile reading becomes **Worth checking out**, also proposed as TODO.
- A glance before disposal becomes **Show before clearing**.
- No attention plus retention becomes **Archive**; disposable mail becomes **Trash**.
- Conflicting evidence or material uncertainty becomes **Needs a decision**.

`src/lib/v3/review.ts` assigns every live row to one section and orders/groups
it. Obligations sort by urgency, worthwhile reading by relevance. Archive and
Trash group by category. Rows stay in place while draft decisions change.
Applied, failed, and undone receipts reflect the execution ledger.

**Jev and Luna.** Jev proposes; Luna (`v3/luna.ts`, the OpenAI model in
`OPENAI_MODEL`, when `OPENAI_API_KEY` is set) independently picks todo, read,
archive or trash for **Needs a decision** and ordinary **Trash** proposals without
a relationship flag. Recipe matches are deterministic
and never sent. Luna's choice counts when its confidence is at least
`MAILWARD_SECOND_OPINION_THRESHOLD` (default 0.6). Todo and read both mean TODO.
The row toggle shows Jev's proposal as a ring and Luna's choice as a dot, so a
dot on the ring means they agree.

- A firm proposal that Luna contradicts, or a clearing row whose sender matters,
  asks for a closer look: it sorts first, and in Archive and Trash it moves to a
  **Look closer** group. Section bulk offers **Trash N agreed** (everything else)
  beside **Trash all N** (everything, to undo row by row).
- **Needs a decision** groups rows into bands by Jev's leaning and Luna's choice
  ("Both say TODO", "Jev Trash · Luna TODO", "Luna says Trash"…), bands with a
  TODO voice first. **Accept N agreed** marks the bands where both agree.

Relationship signals (`v3/signals.ts`) need no model and no per-email Gmail call:

- the account holder has sent at least two messages to the sender, or at least
  two messages in the thread, counted from the local sent-mail index;
- the sender's address is in the optional context pack
  (`MAILWARD_CONTEXT_PACK`, default `context-pack.json` next to the database);
- the sender's domain is in the context pack and Google's own
  Authentication-Results (authserv-id `mx.google.com`) show DKIM or SPF pass for it.

Luna runs in the background follow-up stage after the one-time backfill refreshes
relationship signals. It uses batches of 40 through the Responses API with no
tools and a strict JSON schema.
It sees the guidance text and each row's headers and clipped body as data that
the prompt marks untrusted, never Jev's verdict. Rows in a batch share a prompt,
so a hostile email could at most sway other rows' choices; a disagreement only
asks for a closer look and nothing is applied without review. Choices are
stored in `v3_second_opinions` (`flagged` records a disagreement with Jev) and
reused for the same assessment, model and prompt version. `v3-report` shows how
often each voice matched the reviewer, and whom the reviewer sided with when
they disagreed.

The same stage extracts **commitments** from sent mail of the last
`MAILWARD_COMMITMENTS_DAYS` (default 14), at most 30 new messages per run
(`v3/commitments.ts`). Bodies are fetched only for those messages. Quoted
history is cut deterministically before the model sees anything: Gmail, Apple
and Outlook quote wrappers, "On … wrote:" and "… kirjoitti:" attributions,
`>` lines, forwarded sections, From/Sent and Lähettäjä headers, and the
signature. Luna lists the owner's own promises as paraphrases of at most 100
characters with an optional due date. Only paraphrases are stored
(`v3_commitments`), and each message is processed once.

The sent-mail index (`v3/sent.ts`) stores recipients and thread IDs, never
bodies. Each run tops it up with one `in:sent` list plus header fetches for new
messages, in parallel with assessment. The first run backfills
`MAILWARD_SENT_BACKFILL_DAYS` (default 730) in a background follow-up stage
after the review is usable, then recomputes signals; the page polls until the
follow-up finishes.

Rows offer TODO, Archive, Trash, Leave, and Done. Done records satisfied attention
and requires explicit final handling. A different disposition is instance
feedback; optional chips and notes add context. Completion is distinct from a
classifier correction. Leave records review without a fabricated Gmail action.

The page has two zones. **Needs you** (Needs action, Needs a decision, Worth
checking out) shows a subject and a two-line preview per row; **Clear out**
(Show before clearing, Archive, Trash) keeps dense single-line rows. Each zone and
the apply bar offer **Accept N agreed**, the union of the sections' agreed bulk
choices (`bulkChoiceOf(row, true)`).

Opening the page starts a check when the newest run is not completed or is more
than 15 minutes old (`src/lib/v3/startup.ts`); the first check of an account
stays explicit. Unapplied drafts carry over to unchanged threads. Fixture
accounts (placeholder tokens) never check on their own. `startAssessment`
refreshes an expired access token before recording a run, so a revoked grant
returns `reauth_required` at once and the page goes straight to Google with a
`login_hint`; automatic redirects back off for three minutes.

The page records its own use for later improvement (`v3/telemetry.ts`): one
`decide` event per row choice with its control (`via`), one `bulk` event per
bulk action, plus open, check, sign-in, row-open, panel, jump, group, undo and
apply events, and key counts per visit. Details hold ids, section keys, choices,
counts and timings, are capped at 2 KB, and never include mail content.

Draft choices persist locally across reloads. **Apply** submits the reviewed set.
The service validates account/run membership, duplicate decisions, prior reviews,
current unread message IDs, and show-before-clearing acknowledgement before
execution. Gmail failures are isolated per action; OAuth failures surface as
`reauth_required`. Show-before-clearing requires human acknowledgement, not merely
an assessment by the model.

There is no auto-apply or policy-promotion workflow. Existing automation trust is
never inherited by a policy revision.

## Settings

`/settings` is where an account's configuration is visible and editable.
`settings.ts` loads and changes it; nothing there calls Gmail or Jev.

- **Guidance** is the policy, stored as ordered cards (`v3_policies.sections`).
  Only enabled card bodies, joined by blank lines, reach Jev; titles never do.
  A change to that text appends a version and the next run reassesses with it.
  Title-only or switched-off-text edits update the current version in place.
  Text-only revisions (imports, older agent edits) split into cards that
  reproduce the exact text. Saves check the expected policy ID.
- **Recipes** are adopted per account from the shipped catalogue or written as
  JSON in the UI or by an agent (`v3-recipe`). Edits append a recipe version and
  retire the previous one; assessments record the key and version that matched.
  A dry run checks a recipe against the last 30 days of stored representations.
- **History** lists policy versions with actor and note; restoring appends a copy.
- **About Jev** shows the six questions as sent, read-only. They are program, not
  configuration.
- **Setup** composes the first policy from a name and role, the starter cards
  and optional suggested cards, and adopts chosen recipes. A run started before
  setup gets the starter guidance and recommended recipes.

## Gmail and persistence

SQLite is the whole durable system state. `DATABASE_PATH` defaults to
`./data/emails.db`. Drizzle migrations are applied at startup, and stale running
sessions older than two hours are marked failed. Migration history is retained
so both existing installations and empty fixture databases remain supported.

Active records are `tokens`, `threads`, `runs`, `run_steps`, `actions`, plus
`v3_policies`, `v3_recipes`, `v3_assessments`, `v3_run_items`, `v3_reviews`, `v3_call_logs`,
the sent-mail index `v3_sent_messages`/`v3_sent_recipients`, per-run `v3_signals`, `v3_second_opinions`, and `v3_commitments`.
Thread rows keep Google's Authentication-Results in `raw_headers`.
Assessment, review, and Gmail execution are separate records. Policies are
versioned; reviews retain actor/provenance and link to action receipts.

After each run, follow-up stage, Apply and Undo, `v3/export.ts` rewrites
`review-state.json` atomically (mode 600) in `MAILWARD_EXPORT_DIR`, default
`export/` next to the database. It holds the latest run per account in
structured form for tools that must not see mail: thread and assessment IDs,
section, proposal, review and execution, Jev's choices and probabilities, sender
address and domain, signal kinds, Luna's verdict, and the subject cut to 80
characters, plus commitments from the last 30 days. It never includes bodies,
snippets, links, reasons or notes.

`src/lib/server/gmail/execution.ts` applies thread-level actions and records
`prior_state` for undo. Archive clears INBOX and UNREAD; Trash uses Gmail trash,
never permanent deletion; TODO adds the label and preserves unread state. Undo
uses the stored payload and Gmail inverses. Trash/untrash preserves Gmail's
message read states. OAuth refresh and reauthorization live in `gmail/`.

V2's rule engine, UI, APIs, classifiers, and maintenance scripts are retired to
Git history (the `v2` tag records the baseline). Legacy rule, proposal, verdict,
classification, and telemetry tables remain for historical records and snapshot
comparisons. Existing accounts reuse their stored v3 policy; new accounts go through
setup. Accounts that existed before recipes keep the calendar rule as an adopted
recipe at the same key and version. The daily app never reads legacy rules or verdicts.
Schema cleanup must not drop historical records or rewrite old migrations.

## Offline learning and tooling

`bun run v3-report <accountId> --days 7` reads current policy text, lineage,
assessment mix, reviewed-choice agreement by policy/rubric/model/source,
corrections, completion, usage, execution, and undo. `--case` retrieves the exact
stored evidence without Gmail calls. The repository weekly-review skill uses
these helpers to propose compact improvements for approval. Done, Skip and
unresolved reviews stay outside agreement denominators; deterministic verdicts
are separate from Jev. A capable agent can propose bounded policy revisions
using this evidence. `createPolicyRevision` appends a
new review-first version; `v3-policy` previews a full replacement, then atomically
checks the expected policy ID before applying an approved revision. No scheduled
learner modifies production prompts.

Evaluation scripts capture/replay private corpora, publish evaluated snapshots
as new review-only runs, or replay the account's recipes. Keep corpora/results
outside Git. Historical v2 suggestions are comparisons, not ground truth.
Replayed snapshots remain subject to current-message validation when applied.

Explicit reassessment with a larger representation, calibration on held-out
cases, and CLI/MCP adapters remain follow-up work.

## Development verification

Run `bun test`, `bun run check`, and `bun run build`. Tests cover representation
safety, missing evidence, calendar handling, resolver mappings, migration/policy
bootstrap, cached retries, stale/duplicate reviews, completion, acknowledgement,
undo, and section/group ordering.

Never run implementation tests against the original live database. Preview with
`scripts/v3-fixture.ts` and a separate `DATABASE_PATH`; fixtures contain no usable
Gmail credentials. See [README](README.md) for setup and preview commands.
