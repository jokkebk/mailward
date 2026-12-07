# Mailward

Review-first triage for unread Gmail. Mailward reads each unread thread once,
proposes what to do with it, and puts every thread on one review page. You confirm
or change each proposal. Gmail changes only when you press **Apply**, and every
action can be undone.

![Reviewing a demo inbox: accept proposals with the keyboard, decide the unclear ones, clear whole sections, then apply](docs/demo.png)

- **Six sections on one page:** Needs action, Worth checking out, Needs a decision,
  Show before clearing, Archive and Trash.
- **Guidance you write.** Short guidance cards tell the model what matters to
  you. Each row can show exactly what the model saw.
- **Recipes handle the obvious mail.** Filters for receipts, calendar replies and sign-in
  codes skip the model. You still review what they propose.
- **Reversible changes.** Trash is Gmail trash, never permanent deletion. Archive marks
  the thread read. TODO adds a label and keeps it unread.

Assessment uses [Jev](https://docs.typesafe.ai/introduction), TypeSafe's
decision model, through TypeSafe's direct API. Jev returns typed answers with
probabilities. Mailward pins `jev-1.13.0`; you provide your own TypeSafe key.

## Try the demo

You need [Bun](https://bun.sh). You don't need a Google or TypeSafe account.

```bash
bun install
bun run demo
```

The demo opens at http://localhost:4873 with a sample inbox. You can review and
open rows and edit settings. The demo has no Gmail connection, so **Apply** and
**Check for new mail** won't work.

## Set up with your Gmail

```bash
bun install
cp .env.example .env   # fill in the values below
bun run dev            # http://localhost:4873
```

**Google OAuth**

1. Create a project at [console.cloud.google.com](https://console.cloud.google.com)
   and enable the **Gmail API**.
2. Configure the OAuth consent screen. While the app is in **Testing** status,
   add your own address under **Test users**. Google expires refresh tokens for
   testing apps after about a week. When that happens, Mailward goes straight to
   Google's sign-in for that account and checks your mail once you are back.
   If the project belongs to a Google Workspace organization, an **Internal**
   consent screen avoids the weekly expiry.
3. Create **Web application** credentials with the redirect URI
   `http://localhost:4873/auth/callback`.
4. Choose **Download JSON** when the client is created, then run
   `bun run scripts/set-oauth-client.ts <downloaded file>`. It writes
   `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` into `.env` (backing up the old
   file), keeps the JSON in `~/.config/mailward/` and prints no secrets.

**TypeSafe.** Create a key at [console.typesafe.ai](https://console.typesafe.ai),
add some credit, and set it as `TYPESAFE_API_KEY`.

**OpenAI (optional).** Set `OPENAI_API_KEY`, `OPENAI_MODEL` and optionally
`OPENAI_REASONING_EFFORT` for Luna's second look. Without a key, Mailward skips it.

Restart the dev server after changing `.env` so it loads the new values.

Open the app, connect your account, and finish the short setup: your name and role,
starter guidance and suggested recipes. Then choose **Check for new mail**.

Deadlines and event times are judged in the system time zone. To use another
zone, set `MAILWARD_TIME_ZONE` (for example `America/New_York`).

## Cost

Jev bills input tokens only, at **$0.042 per million**. That was the listed
price in October 2026; [TypeSafe](https://typesafe.ai) has the current rate.
A typical thread uses about 5,000 tokens.

| | Approximate cost |
|---|---|
| One thread | $0.0002 |
| A check of 100 unread threads | $0.02 |
| A daily 100-thread check for a month | $0.60 |

Recipe matches cost nothing, and so do threads that were already assessed and haven't changed.

Luna's second look can add OpenAI calls to a check, billed at your
model's rate. Verdicts are reused for unchanged threads.

## Privacy

All state, including your Google tokens, stays in one local SQLite file
(`./data/emails.db`). For each unread thread that no recipe handles, Mailward
sends TypeSafe the headers, clipped body text, links and calendar details,
together with your guidance. Mailward has no login of its own, so run it only
on localhost.

The review page records how it is used in the same file (`v3_ui_events`, and
the control behind each decision on `v3_reviews.via`): which buttons, bulk
actions and keys you use, row opens, checks and sign-in redirects, with timings.
These records hold ids, section names and counts, never subjects, senders or
text, and they never leave your machine. `bun run v3-report` summarizes them.

If you set `OPENAI_API_KEY`, OpenAI becomes a second processor of your mail.
After each check, Mailward sends Jev's **Needs a decision** rows and ordinary
**Trash** proposals without a relationship flag to your `OPENAI_MODEL` for a
second opinion. Each eligible thread
is sent as headers and up to 1,500 characters of body text, together with your
guidance. Your own sent mail is indexed locally by recipient only. The text you
wrote in the last two weeks, with quoted replies removed, is also sent to the
model to list your commitments. Only the short paraphrases are stored.

## Daily use

1. **Open Mailward.** Opening the page checks for new mail when the last check
   is more than 15 minutes old, scanning unread inbox threads from the last 30
   days. Use **Check for new mail** later in a long session.
2. **Review.** The page has two parts. **Needs you** holds Needs action, Needs a
   decision and Worth checking out, with room to read. **Clear out** holds Show
   before clearing, Archive and Trash, mail that only needs a scan for
   exceptions. **Accept N agreed** marks every settled proposal at once and moves
   you to the first row still undecided.
   A ring marks the proposal and a filled button marks your choice.
   A dashed ring marks a tentative suggestion on a row Jev couldn't decide.
   Section buttons accept all remaining proposals in that section.
   With an OpenAI key, Luna can add its own choice to eligible rows after the
   review appears. A dot on the ring means both agree. Rows where they
   disagree, or mail headed for Trash from someone you have written to, sort
   first under **Look closer**. **Trash N agreed** takes everything else;
   **Trash all** takes everything. Needs a decision is grouped by what Jev and
   Luna each suggest, and **Accept N agreed** takes the bands where they agree.
   **Done** means you've handled the thread, and asks what should happen to it next.
3. **Apply.** Apply is the only step that changes Gmail. Choices you haven't
   applied survive a reload, and you can undo each applied action.

| Key | Action |
|---|---|
| `j` / `k` | Next / previous row |
| `y` | Accept the proposal |
| `a` | Accept every agreed proposal |
| `n` | Next undecided row |
| `t` `e` `#` `l` `d` | TODO, Archive, Trash, Leave, Done |
| `o` | Open the row |
| `?` | All shortcuts |

To improve proposals, edit your guidance and recipes on **Settings**. Edits to
guidance are versioned, and you can restore an earlier version. A coding agent
can also review your feedback and suggest guidance changes. See
[AGENTS.md](AGENTS.md).

## Limitations

- Supports Gmail only, for one user on localhost.
- Applies nothing automatically.

## Contributing

[AGENTS.md](AGENTS.md) is the developer guide for people and coding agents.

## License

[MIT](LICENSE)
