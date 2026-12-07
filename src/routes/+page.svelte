<script lang="ts">
  import { onMount } from 'svelte';
  import V3Row from '$lib/components/V3Row.svelte';
  import Icon from '$lib/components/v3/Icon.svelte';
  import type { DecisionVia, ReviewDecision, ReviewItem } from '$lib/types/v3';
  import {
    ACTION_LABEL, APPLIED_LABEL, agreedLabel, buildSections, bulkChoiceOf, bulkLabel, choiceOf, decide, lunaChoice, needsSeen, parseSender, sectionOf, suggestionOf,
    type Choice, type SectionKey, type Subgroup
  } from '$lib/v3/review';
  import { authErrorText, autoCheckDue, mayRedirectForAuth } from '$lib/v3/startup';

  type Run = { id: string; status: string; started_at: number; ended_at: number | null };
  type Policy = { id: string; version_no: number; text: string; import_report: string | null };
  type RunData = {
    run: Run | null; policy: Policy | null; items: ReviewItem[]; calls: unknown[]; steps: unknown[];
    replay?: { sourceRunId: string; assessedAt: number } | null; setupNeeded?: boolean; live?: boolean;
  };
  type Notice = { text: string; tone: 'info' | 'success' | 'error' };
  const EMPTY: RunData = { run: null, policy: null, items: [], calls: [], steps: [] };
  const KEY_CHOICE: Record<string, Choice> = { t: 'label_todo', e: 'archive', '#': 'trash', Delete: 'trash', Backspace: 'trash', l: 'leave', d: 'done' };
  const TALLY_ORDER: Choice[] = ['label_todo', 'archive', 'trash', 'leave', 'done'];

  let accounts = $state<string[]>([]);
  let accountId = $state('');
  let data = $state<RunData>(EMPTY);
  let loaded = $state(false);
  let drafts = $state<Record<string, ReviewDecision>>({});
  let open = $state<Record<string, boolean>>({});
  let collapsed = $state<Record<string, boolean>>({});
  let focusedId = $state<string | null>(null);
  let busy = $state(false);
  let notice = $state<Notice | null>(null);
  let showKeys = $state(false);
  /** Gmail refused the stored sign-in and an automatic redirect was not possible. */
  let signedOut = $state(false);

  // Usage telemetry, local only (v3_ui_events): which controls are used, never
  // mail content. Fixture accounts are not recorded.
  const session = crypto.randomUUID();
  const openedAt = Date.now();
  let queue: { event: string; at: number; runId: string | null; detail?: Record<string, unknown> }[] = [];
  let keyCounts: Record<string, number> = {};
  function track(event: string, detail?: Record<string, unknown>) {
    if (!accountId || !data.live) return;
    queue.push({ event, at: Date.now(), runId: data.run?.id ?? null, detail });
  }
  function flush(beacon = false) {
    if (!queue.length || !accountId) return;
    const url = `/api/v3/events?accountId=${encodeURIComponent(accountId)}`, body = JSON.stringify({ session, events: queue });
    queue = [];
    if (beacon) navigator.sendBeacon(url, body); else void fetch(url, { method: 'POST', body, keepalive: true }).catch(() => {});
  }
  function onVisibility() {
    if (document.visibilityState === 'hidden') { track('pause', { keys: keyCounts, pending: pending.length, ms: Date.now() - openedAt }); keyCounts = {}; flush(true); }
    else track('resume');
  }

  const model = $derived(buildSections(data.items));
  const live = $derived(model.sections.flatMap((s) => s.rows));
  const liveById = $derived(new Map(live.map((i) => [i.id, i])));
  const pending = $derived(Object.values(drafts));
  const running = $derived(data.run?.status === 'running');
  // Background follow-up after the run is reviewable; a step stuck by a server
  // restart stops counting after ten minutes.
  const followingUp = $derived((data.steps as { stage: string; status: string; started_at?: number }[])
    .some((s) => s.stage === 'v3_follow_up' && s.status === 'running' && Date.now() - (s.started_at ?? 0) < 600_000));
  const canApply = $derived(!!pending.length && !busy && data.run?.status === 'completed');
  const anyApplied = $derived(model.reviewed.some((i) => i.action_status === 'applied'));
  // Every row whose proposal is settled and that nothing asks a closer look at.
  const agreedRows = $derived(live.filter((r) => !drafts[r.id] && bulkChoiceOf(r, true)));
  const tally = $derived(TALLY_ORDER.map((c) => ({ choice: c, n: pending.filter((d) => choiceOf(d) === c).length })).filter((t) => t.n));
  // Two jobs on one page: mail that needs reading and a decision, and mail Jev
  // has settled that only needs a scan for exceptions before it is cleared.
  const ZONES = [
    { key: 'attend', title: 'Needs you', hint: 'Read, reply or decide', sections: ['needs_action', 'decision', 'worth_reading'] },
    { key: 'clear', title: 'Clear out', hint: 'Settled for you: scan for exceptions, then accept', sections: ['show_me', 'archive', 'trash'] }
  ] as const;
  const zones = $derived(ZONES.map((z) => {
    const sections = z.sections.map((k) => model.sections.find((s) => s.def.key === k)!);
    return { ...z, sections, rows: sections.flatMap((s) => s.rows) };
  }));
  // Keyboard order follows the page, skipping rows inside collapsed groups.
  const order = $derived(zones.flatMap((z) => z.sections).flatMap((s) => s.groups
    ? s.groups.flatMap((g) => (groupCollapsed(s.def.key, g) ? [] : g.rows))
    : s.rows).map((r) => r.id));

  onMount(() => {
    void (async () => {
      // The OAuth callback lands here with the account it connected, or an error.
      const params = new URLSearchParams(location.search);
      const returned = params.get('accountId'), authError = params.get('error');
      if (returned || authError) history.replaceState(null, '', location.pathname);
      const response = await fetch('/api/accounts');
      if (!response.ok) { notice = { text: 'Could not load connected Gmail accounts.', tone: 'error' }; loaded = true; return; }
      accounts = (await response.json()).accounts;
      const saved = localStorage.getItem('mailward-account');
      accountId = returned && accounts.includes(returned) ? returned : saved && accounts.includes(saved) ? saved : accounts[0] || '';
      if (accountId) { localStorage.setItem('mailward-account', accountId); await refresh(); }
      loaded = true;
      // Opening Mailward is the request for fresh mail: check without a click,
      // and go straight to Google if Gmail wants a new sign-in.
      const auto = !authError && !!accountId && !!data.live && autoCheckDue(data.run);
      track('open', { auto, lastRunMin: data.run ? Math.round((Date.now() - data.run.started_at) / 60_000) : null, lastStatus: data.run?.status ?? null, restored: pending.length, returnedFromGoogle: !!returned, authError });
      if (authError) { signedOut = true; notice = { text: authErrorText(authError), tone: 'error' }; }
      else if (auto) void start({ auto: true });
    })();
    const timer = setInterval(() => { if (accountId && (running || followingUp)) void refresh(); }, 2000);
    const flusher = setInterval(() => flush(), 15_000);
    document.addEventListener('visibilitychange', onVisibility);
    return () => { clearInterval(timer); clearInterval(flusher); document.removeEventListener('visibilitychange', onVisibility); flush(true); };
  });

  async function refresh() {
    const response = await fetch(`/api/v3/run?accountId=${encodeURIComponent(accountId)}`);
    if (!response.ok) { notice = { text: (await response.json()).error || 'Could not load your inbox review.', tone: 'error' }; return; }
    const previousRun = data.run?.id;
    data = await response.json();
    // Unapplied decisions survive a reload of the same run; drop any whose row
    // was reviewed or left the run.
    const saved = previousRun === data.run?.id ? drafts : { ...restoreDrafts(data.run?.id), ...drafts };
    const liveIds = new Set(data.items.filter((i) => !i.review_kind).map((i) => i.id));
    drafts = Object.fromEntries(Object.entries(saved).filter(([id]) => liveIds.has(id)));
  }
  const draftKey = (runId: string) => `mailward-drafts:${runId}`;
  function restoreDrafts(runId: string | undefined): Record<string, ReviewDecision> {
    if (!runId) return {};
    try { return JSON.parse(localStorage.getItem(draftKey(runId)) ?? '{}'); } catch { return {}; }
  }
  $effect(() => {
    const runId = data.run?.id;
    if (!runId) return;
    try {
      if (pending.length) localStorage.setItem(draftKey(runId), JSON.stringify(drafts));
      else localStorage.removeItem(draftKey(runId));
    } catch { /* storage unavailable: drafts stay in memory */ }
  });

  function switchAccount(next: string) {
    if (pending.length && !confirm(`Discard ${pending.length} unapplied decision${pending.length === 1 ? '' : 's'}?`)) return;
    track('account_switch'); flush();
    accountId = next; localStorage.setItem('mailward-account', next);
    drafts = {}; open = {}; focusedId = null; data = EMPTY; loaded = false;
    void refresh().then(() => (loaded = true));
  }

  /** Automatic checks keep unapplied decisions: they carry over to every thread that did not change. */
  async function start({ auto = false } = {}) {
    if (!auto && pending.length && !confirm(`You have ${pending.length} unapplied decision${pending.length === 1 ? '' : 's'}. Check for new mail anyway? Decisions on threads that change will be dropped.`)) return;
    busy = true; notice = null;
    track('check', { auto, pending: pending.length });
    try {
      const response = await fetch(`/api/v3/run?accountId=${encodeURIComponent(accountId)}`, { method: 'POST' });
      const result = await response.json();
      if (result.code === 'reauth_required') return reconnect(auto, 'check');
      if (!response.ok) throw new Error(result.error || 'The check could not start.');
      signedOut = false; sessionStorage.removeItem(REAUTH_KEY);
      await refresh();
    } catch (error) { notice = { text: error instanceof Error ? error.message : String(error), tone: 'error' }; }
    finally { busy = false; }
  }

  const REAUTH_KEY = 'mailward-reauth-at';
  const authUrl = () => `/auth?account=${encodeURIComponent(accountId)}`;
  /**
   * Gmail refused the stored sign-in (Google expires it weekly for apps in
   * testing). Go to Google at once; unapplied decisions are kept in local
   * storage and the check runs again on return. Automatic redirects back off.
   */
  function reconnect(auto: boolean, from: 'check' | 'apply' | 'undo') {
    const last = Number(sessionStorage.getItem(REAUTH_KEY)) || null;
    if (auto && !mayRedirectForAuth(last)) { signedOut = true; track('reauth_banner', { from }); return; }
    track('reauth_redirect', { auto, from }); flush(true);
    sessionStorage.setItem(REAUTH_KEY, String(Date.now()));
    notice = { text: 'Gmail wants you to sign in again. Opening Google…', tone: 'info' };
    location.href = authUrl();
  }

  /** `log` is off for bulk actions, which record one event for the whole batch. */
  function choose(item: ReviewItem, choice: Choice | null, via: DecisionVia, log = true) {
    if (log) {
      const s = suggestionOf(item);
      track('decide', { id: item.id, section: sectionOf(item), choice, via, suggested: s?.choice ?? null, firm: s?.firm ?? null, luna: lunaChoice(item), changed: !!drafts[item.id] });
    }
    if (!choice) { const { [item.id]: _, ...rest } = drafts; drafts = rest; return; }
    const next = { ...decide(item, choice, drafts[item.id]), via };
    // Choosing on a visible row is the reviewer's acknowledgement that they saw it.
    drafts = { ...drafts, [item.id]: needsSeen(item, next) ? { ...next, acknowledged: true } : next };
  }
  function patch(item: ReviewItem, change: Partial<ReviewDecision>) {
    const current = drafts[item.id];
    if (!current) return;
    const next = { ...current, ...change };
    track('feedback', { id: item.id, section: sectionOf(item), chip: change.chip, note: change.note !== undefined ? !!change.note : undefined, after: change.finalDisposition });
    drafts = { ...drafts, [item.id]: needsSeen(item, next) ? { ...next, acknowledged: true } : next };
  }
  /** "All" marks every firm proposal; "agreed" leaves rows that need a closer look to the reviewer. */
  function acceptAll(rows: ReviewItem[], agreedOnly: boolean, via: DecisionVia, where: string | null = null) {
    let n = 0;
    for (const row of rows) {
      const c = drafts[row.id] ? null : bulkChoiceOf(row, agreedOnly);
      if (c) { choose(row, c, via, false); n++; }
    }
    track('bulk', { via, where, n });
  }

  /** One step for the settled majority; focus lands on what is left to decide. */
  function acceptAgreed() {
    acceptAll(agreedRows, true, 'all_agreed');
    nextUndecided();
  }
  function nextUndecided() {
    const i = focusedId ? order.indexOf(focusedId) : -1;
    focusRow([...order.slice(i + 1), ...order.slice(0, i + 1)].find((id) => !drafts[id]));
  }

  function clearAll(rows: ReviewItem[], where: string) {
    track('bulk_clear', { where, n: rows.filter((r) => drafts[r.id]).length });
    const ids = new Set(rows.map((r) => r.id));
    drafts = Object.fromEntries(Object.entries(drafts).filter(([id]) => !ids.has(id)));
  }
  const pickable = (rows: ReviewItem[], agreedOnly = false) => rows.filter((r) => !drafts[r.id] && bulkChoiceOf(r, agreedOnly));
  const decidedCount = (rows: ReviewItem[]) => rows.filter((r) => drafts[r.id]).length;

  function groupCollapsed(section: SectionKey, g: Subgroup) { return collapsed[`${section}:${g.key}`] ?? g.rule; }
  function toggleGroup(section: SectionKey, g: Subgroup) { track('group_toggle', { section, group: g.key, open: groupCollapsed(section, g) }); collapsed = { ...collapsed, [`${section}:${g.key}`]: !groupCollapsed(section, g) }; }
  function senders(rows: ReviewItem[]) {
    const names = [...new Set(rows.map((r) => parseSender(r.representation.messages[0]?.from ?? '').name))];
    return names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');
  }

  async function submit() {
    if (!canApply || !data.run) return;
    busy = true; notice = null;
    try {
      track('apply', { n: pending.length, msSinceOpen: Date.now() - openedAt, msSinceRunEnd: data.run.ended_at ? Date.now() - data.run.ended_at : null,
        by: Object.fromEntries(TALLY_ORDER.map((c) => [c, pending.filter((d) => choiceOf(d) === c).length])) });
      flush();
      const response = await fetch(`/api/v3/review?accountId=${encodeURIComponent(accountId)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: data.run.id, decisions: pending })
      });
      const result = await response.json();
      if (result.code === 'reauth_required') return reconnect(false, 'apply');
      if (!response.ok) throw new Error(result.error || 'Gmail was not changed: the review could not be applied.');
      const outcomes = result.results as { assessmentId: string; status: string }[];
      const byId = new Map(pending.map((d) => [d.assessmentId, d]));
      const counts = new Map<string, number>();
      let failed = 0;
      const stale: string[] = [];
      for (const o of outcomes) {
        if (o.status === 'failed') { failed++; continue; }
        if (o.status === 'stale') { stale.push(liveById.get(o.assessmentId)?.representation.messages[0]?.subject || '(no subject)'); continue; }
        const d = byId.get(o.assessmentId);
        const target = d?.kind === 'done' ? d.finalDisposition ?? 'leave' : d?.disposition ?? 'leave';
        counts.set(target, (counts.get(target) ?? 0) + 1);
      }
      const parts = [...counts].map(([target, n]) => `${n} ${APPLIED_LABEL[target as keyof typeof APPLIED_LABEL].toLowerCase()}`);
      drafts = {};
      const applied = parts.join(', ') || 'nothing';
      // Changed threads keep their rows, undecided, until the next check reassesses them.
      const staleText = stale.length ? ` Not applied, ${stale.length} thread${stale.length === 1 ? '' : 's'} got new mail (check for new mail to reassess): ${stale.join('; ')}.` : '';
      notice = failed
        ? { text: `Applied with ${failed} failure${failed === 1 ? '' : 's'}: ${applied}. See Applied in this review.${staleText}`, tone: 'error' }
        : { text: `Applied: ${applied}.${staleText}`, tone: stale.length ? 'error' : 'success' };
      await refresh();
    } catch (error) { notice = { text: error instanceof Error ? error.message : String(error), tone: 'error' }; }
    finally { busy = false; }
  }
  async function undo(body: { actionId: string } | { runId: string }) {
    busy = true; notice = null;
    track('undo', { scope: 'runId' in body ? 'run' : 'action' });
    try {
      const response = await fetch(`/api/v3/undo?accountId=${encodeURIComponent(accountId)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const result = await response.json();
      if (result.code === 'reauth_required') return reconnect(false, 'undo');
      if ('actionId' in body && (!response.ok || result.status !== 'applied')) throw new Error(result.error || 'Undo failed.');
      if (!response.ok) throw new Error(result.error || 'Undo failed.');
      if ('runId' in body) notice = { text: `Undid ${result.undone} change${result.undone === 1 ? '' : 's'}${result.failed ? `; ${result.failed} could not be undone` : ''}.`, tone: result.failed ? 'error' : 'success' };
      await refresh();
    } catch (error) { notice = { text: error instanceof Error ? error.message : String(error), tone: 'error' }; }
    finally { busy = false; }
  }

  function focusRow(id: string | undefined) {
    if (!id) return;
    focusedId = id;
    const el = document.querySelector<HTMLElement>(`[data-row="${id}"]`);
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: 'nearest' });
  }
  function move(step: number) {
    const i = focusedId ? order.indexOf(focusedId) : -1;
    focusRow(order[i < 0 ? (step > 0 ? 0 : order.length - 1) : Math.min(order.length - 1, Math.max(0, i + step))]);
  }
  function onKeydown(e: KeyboardEvent) {
    const target = e.target as HTMLElement;
    if (e.metaKey || e.ctrlKey || e.altKey || target.closest('input, textarea, select, [contenteditable]')) return;
    if (!data.run || busy) return;
    if (['?', 'j', 'k', 'a', 'n', 'u', 'o', 'y', 'Enter', 'Escape', ...Object.keys(KEY_CHOICE)].includes(e.key)) keyCounts[e.key] = (keyCounts[e.key] ?? 0) + 1;
    if (e.key === '?') { if (!showKeys) track('shortcuts'); showKeys = !showKeys; e.preventDefault(); return; }
    if (e.key === 'Escape') { if (focusedId && open[focusedId]) open = { ...open, [focusedId]: false }; else showKeys = false; return; }
    if (e.key === 'j' || e.key === 'k') { move(e.key === 'j' ? 1 : -1); e.preventDefault(); return; }
    if (e.key === 'a' && agreedRows.length) { acceptAgreed(); e.preventDefault(); return; }
    if (e.key === 'n') { nextUndecided(); e.preventDefault(); return; }
    const item = focusedId ? liveById.get(focusedId) : undefined;
    if (!item) return;
    const onButton = target.closest('button, a');
    if (e.key in KEY_CHOICE) { choose(item, KEY_CHOICE[e.key], 'key'); move(1); }
    else if (e.key === 'y') { const s = suggestionOf(item); if (!s) return; choose(item, s.choice, 'suggestion_key'); move(1); }
    else if (e.key === 'u') choose(item, null, 'key');
    else if (e.key === 'o' || (e.key === 'Enter' && !onButton)) toggleRow(item, 'key');
    else return;
    e.preventDefault();
  }
  function toggleRow(item: ReviewItem, via: 'click' | 'key') {
    if (!open[item.id]) track('row_open', { id: item.id, section: sectionOf(item), via });
    open = { ...open, [item.id]: !open[item.id] };
  }
  function jump(key: string) {
    track('jump', { section: key });
    const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
    document.getElementById(`sec-${key}`)?.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
  }
  function when(time: number) {
    const d = new Date(time);
    const today = new Date();
    const hm = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === today.toDateString()) return `today at ${hm}`;
    if (d.toDateString() === new Date(today.getTime() - 86_400_000).toDateString()) return `yesterday at ${hm}`;
    return `on ${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} at ${hm}`;
  }
  $effect(() => {
    if (notice?.tone !== 'success') return;
    const current = notice;
    const timer = setTimeout(() => { if (notice === current) notice = null; }, 7000);
    return () => clearTimeout(timer);
  });
</script>

<svelte:head><title>{pending.length ? `(${pending.length}) ` : ''}Inbox review · Mailward</title></svelte:head>
<svelte:window onkeydown={onKeydown} />

<main>
  <header class="top">
    <strong class="brand">Mailward</strong>
    {#if accounts.length > 1}
      <select class="account" aria-label="Gmail account" value={accountId} onchange={(e) => switchAccount(e.currentTarget.value)}>
        {#each accounts as account}<option value={account}>{account}</option>{/each}
      </select>
    {:else if accountId}<span class="account">{accountId}</span>{/if}
    {#if data.run}
      <span class="runinfo">
        {#if running}<span class="spinner" aria-hidden="true"></span> Checking unread mail…
        {:else}{data.items.length} unread thread{data.items.length === 1 ? '' : 's'}, assessed {when(data.replay?.assessedAt ?? data.run.started_at)}{#if data.replay}<span class="replay" title="These assessments were replayed from an earlier run">replay</span>{/if}{#if followingUp}<span class="followup" title="Luna's second opinion is still running; rows may regroup when it arrives"><span class="spinner" aria-hidden="true"></span> second look…</span>{/if}{/if}
      </span>
    {/if}
    <span class="spacer"></span>
    {#if accountId}<a class="quiet" href="/settings" onclick={() => { track('settings'); flush(true); }} title={data.policy ? `Guidance v${data.policy.version_no}, recipes and history` : 'Set up guidance and recipes'}><Icon name="gear" size={13} /> Settings</a>{/if}
    {#if data.run}<button class="btn" disabled={!accountId || busy || running || followingUp} title={followingUp ? 'Available once the second look finishes' : undefined} onclick={() => start()}><Icon name="refresh" size={13} /> Check for new mail</button>{/if}
  </header>

  {#if signedOut || (data.run?.status === 'reauth_required' && !busy)}
    <p class="banner warn signin">Gmail signed Mailward out. <a class="btn primary" href={authUrl()}>Reconnect Gmail</a> The check runs again when you are back.</p>
  {:else if data.run?.status === 'failed'}
    <p class="banner warn">The last check stopped before finishing. Rows below are what it assessed. <button class="linkish" onclick={() => start()}>Check again</button></p>
  {:else if running}
    <p class="banner">Jev is assessing new threads. Rows appear as they are ready; you can apply once the check finishes.</p>
  {/if}

  {#if !loaded}
    <div class="sheet placeholder" aria-busy="true"><span class="spinner"></span> Loading your review…</div>
  {:else if !accounts.length}
    <div class="sheet welcome"><h2>Connect Gmail to start</h2><p>Mailward reads your unread mail, suggests what needs you and what can be cleared, and changes nothing until you apply.</p><a class="btn primary" href="/auth">Connect Gmail</a></div>
  {:else if !data.run && data.setupNeeded}
    <div class="sheet welcome"><h2>Welcome to Mailward</h2><p>Before the first check, take a minute to tell Jev whose inbox this is and how you like mail handled. You can skip it and start from sensible defaults; everything stays editable in Settings.</p>
      <div class="ctas"><a class="btn primary" href="/settings">Set up Mailward</a><button class="quiet" disabled={busy} onclick={() => start()}>Skip and use the defaults</button></div></div>
  {:else if !data.run}
    <div class="sheet welcome"><h2>Review your unread mail</h2><p>Jev sorts unread threads into what needs action, what is worth reading and what can be cleared. You decide each one; nothing changes in Gmail until you apply.</p><button class="btn primary" disabled={busy} onclick={() => start()}>Check unread mail</button></div>
  {:else}
    <nav class="overview" aria-label="Sections">
      {#each zones as z (z.key)}
        {#if z.rows.length}
          <div class="ozone {z.key}" style:flex-grow={z.rows.length}>
            <span class="olabel">{z.title}</span>
            <div class="osegs">
              {#each z.sections as s (s.def.key)}
                {#if s.rows.length}
                  {@const done = decidedCount(s.rows)}
                  <button class="seg {s.def.key}" class:complete={done === s.rows.length} style:flex-grow={s.rows.length} onclick={() => jump(s.def.key)} title="{done} of {s.rows.length} decided">
                    <span class="sn">{s.rows.length}</span><span class="st">{s.def.title}</span>
                    <span class="bar"><span class="fill" style:width="{(done / s.rows.length) * 100}%"></span></span>
                  </button>
                {/if}
              {/each}
            </div>
          </div>
        {/if}
      {/each}
      {#if model.reviewed.length}
        <div class="ozone done">
          <span class="olabel">Done</span>
          <div class="osegs"><button class="seg reviewed" onclick={() => jump('reviewed')}><span class="sn">{model.reviewed.length}</span><span class="st">Applied</span><span class="bar"></span></button></div>
        </div>
      {/if}
    </nav>

    {#each zones as z (z.key)}
      {#if z.rows.length}
        {@const zagreed = z.rows.filter((r) => !drafts[r.id] && bulkChoiceOf(r, true))}
        {@const zdone = decidedCount(z.rows)}
        <div class="zone {z.key}">
          <header class="zonehead">
            <h2>{z.title}</h2><span class="zn">{z.rows.length}</span>
            <span class="zhint">{z.hint}</span>
            <span class="spacer"></span>
            {#if zdone}<span class="progress">{zdone === z.rows.length ? 'All decided' : `${zdone} of ${z.rows.length} decided`}</span>{/if}
            {#if zagreed.length}<button class="btn zaccept" title="Mark every row here whose proposal is settled and that nothing asks a closer look at" onclick={() => acceptAll(zagreed, true, 'zone_agreed', z.key)}><Icon name="check" size={13} /> Accept {zagreed.length} agreed</button>{/if}
          </header>
          {#each z.sections as s (s.def.key)}
            {#if s.rows.length}
              {@const firm = pickable(s.rows)}
              {@const agreed = pickable(s.rows, true)}
              {@const done = decidedCount(s.rows)}
              <section id="sec-{s.def.key}" class="section {s.def.key}" class:complete={done === s.rows.length} aria-labelledby="h-{s.def.key}">
                <header class="band">
                  <h3 id="h-{s.def.key}">{s.def.title}</h3>
                  <span class="n">{s.rows.length}</span>
                  <span class="hint">{s.def.hint}</span>
                  <span class="spacer"></span>
                  {#if done}<span class="progress">{done === s.rows.length ? '✓ All decided' : `${done} of ${s.rows.length} decided`}</span>{/if}
                  {#if agreed.length && (agreed.length < firm.length || !s.def.bulk)}
                    <button class="bulk {s.def.bulk ?? 'agreed'}" title="Every row where Jev and Luna agree and nothing asks for a closer look" onclick={() => acceptAll(s.rows, true, 'section_agreed', s.def.key)}>{agreedLabel(s.def.bulk, agreed.length)}</button>
                  {/if}
                  {#if s.def.bulk && firm.length}
                    <button class="bulk {s.def.bulk}" onclick={() => acceptAll(s.rows, false, 'section_all', s.def.key)}>{bulkLabel(s.def.bulk, firm.length, firm.length === s.rows.length)}</button>
                  {:else if done && !agreed.length}
                    <button class="quiet" onclick={() => clearAll(s.rows, s.def.key)}>Clear</button>
                  {/if}
                </header>
                {#if s.groups}
                  {#each s.groups as g (g.key)}
                    {@const shut = groupCollapsed(s.def.key, g)}
                    {@const gfirm = pickable(g.rows)}
                    {@const gdone = decidedCount(g.rows)}
                    <div class="group" class:shut class:look={g.key === 'look'}>
                      <button class="grouphead" aria-expanded={!shut} onclick={() => toggleGroup(s.def.key, g)}>
                        <span class="chev"><Icon name="chevron" size={12} /></span>
                        <span class="gicon"><Icon name={g.icon} size={13} /></span>
                        <span class="gtitle">{g.title}</span><span class="n">{g.rows.length}</span>
                        {#if g.hint}<span class="hint">{g.hint}</span>{/if}
                        {#if shut}<span class="names">{senders(g.rows)}</span>{/if}
                      </button>
                      {#if gdone}<span class="progress">{gdone === g.rows.length ? 'All decided' : `${gdone} of ${g.rows.length}`}</span>{/if}
                      {#if g.bulk && gfirm.length && s.groups.length > 1}
                        <button class="minibulk {g.bulk}" onclick={() => acceptAll(g.rows, false, 'group', `${s.def.key}:${g.key}`)}>{ACTION_LABEL[g.bulk]} {gfirm.length}</button>
                      {/if}
                    </div>
                    {#if !shut}
                      {#each g.rows as item (item.id)}
                        <V3Row {item} section={s.def.key} {accountId} roomy={z.key === 'attend'} draft={drafts[item.id]} focused={focusedId === item.id} expanded={!!open[item.id]}
                          onToggle={() => toggleRow(item, 'click')} onChoose={(c) => choose(item, c, 'button')} onPatch={(p) => patch(item, p)} onTrack={track}
                          onUndo={(actionId) => undo({ actionId })} onFocus={() => (focusedId = item.id)} />
                      {/each}
                    {/if}
                  {/each}
                {:else}
                  {#each s.rows as item (item.id)}
                    <V3Row {item} section={s.def.key} {accountId} roomy={z.key === 'attend'} draft={drafts[item.id]} focused={focusedId === item.id} expanded={!!open[item.id]}
                      onToggle={() => toggleRow(item, 'click')} onChoose={(c) => choose(item, c, 'button')} onPatch={(p) => patch(item, p)} onTrack={track}
                      onUndo={(actionId) => undo({ actionId })} onFocus={() => (focusedId = item.id)} />
                  {/each}
                {/if}
              </section>
            {/if}
          {/each}
        </div>
      {/if}
    {/each}

    {#if !live.length && !running}
      <div class="sheet allclear"><Icon name="check" size={18} /><div><strong>Every thread in this review has been handled.</strong> Check for new mail when more arrives.</div></div>
    {/if}

    {#if model.reviewed.length}
      <div class="zone done">
        <section id="sec-reviewed" class="section reviewed" aria-labelledby="h-reviewed">
          <header class="band">
            <h3 id="h-reviewed">Applied in this review</h3>
            <span class="n">{model.reviewed.length}</span>
            <span class="hint">What changed in Gmail; each change can be undone</span>
            <span class="spacer"></span>
            {#if anyApplied}<button class="quiet" disabled={busy} onclick={() => data.run && undo({ runId: data.run.id })}>Undo all</button>{/if}
          </header>
          {#each model.reviewed as item (item.id)}
            <V3Row {item} section={null} {accountId} expanded={!!open[item.id]} onToggle={() => (open = { ...open, [item.id]: !open[item.id] })}
              onChoose={() => {}} onPatch={() => {}} onUndo={(actionId) => undo({ actionId })} onFocus={() => (focusedId = item.id)} />
          {/each}
        </section>
      </div>
    {/if}

    <details class="rundetails"><summary>Run details</summary><pre>{JSON.stringify({ stages: data.steps, calls: data.calls }, null, 2)}</pre></details>
  {/if}

  {#if notice}
    <div class="notice {notice.tone}" role={notice.tone === 'error' ? 'alert' : 'status'}>
      <span>{notice.text}</span><button class="close" aria-label="Dismiss" onclick={() => (notice = null)}>×</button>
    </div>
  {/if}

  {#if data.run && (live.length || pending.length)}
    <footer class="applybar">
      {#if pending.length && pending.length < live.length}
        <button class="count" title="Jump to the next undecided row (n)" onclick={nextUndecided}><strong>{pending.length}</strong> of {live.length} decided</button>
      {:else}<div class="count"><strong>{pending.length}</strong> of {live.length} decided</div>{/if}
      <div class="tally" aria-label="Decisions by action">
        {#each tally as t (t.choice)}<span class="t {t.choice}"><i></i>{t.n} {ACTION_LABEL[t.choice]}</span>{/each}
      </div>
      <span class="spacer"></span>
      <div class="keys-wrap">
        <button class="quiet" aria-expanded={showKeys} onclick={() => { if (!showKeys) track('shortcuts'); showKeys = !showKeys; }}>Shortcuts</button>
        {#if showKeys}
          <div class="keys" role="dialog" aria-label="Keyboard shortcuts">
            <p><kbd>j</kbd><kbd>k</kbd> next / previous</p>
            <p><kbd>y</kbd> accept Jev's suggestion</p>
            <p><kbd>a</kbd> accept all agreed <kbd>n</kbd> next undecided</p>
            <p class="legend">Ring: Jev's proposal · dot: Luna's choice</p>
            <p><kbd>t</kbd> TODO <kbd>e</kbd> archive <kbd>#</kbd> trash</p>
            <p><kbd>l</kbd> leave <kbd>d</kbd> done <kbd>u</kbd> clear</p>
            <p><kbd>o</kbd> open or close <kbd>?</kbd> this list</p>
          </div>
        {/if}
      </div>
      {#if agreedRows.length}
        <button class="btn" disabled={busy} title="Mark every row where the proposal is settled and nothing asks for a closer look (a)" onclick={acceptAgreed}><Icon name="check" size={13} /> Accept {agreedRows.length} agreed</button>
      {/if}
      <button class="btn primary" disabled={!canApply} onclick={submit}>
        {busy ? 'Applying…' : pending.length ? `Apply ${pending.length} decision${pending.length === 1 ? '' : 's'}` : 'Apply decisions'}
      </button>
    </footer>
  {/if}
</main>

<style>
  main { --who-width: 11.5rem; max-width: 1240px; margin: 0 auto; padding-bottom: .6rem; font-size: 13px; }
  .spacer { flex: 1; }

  .top { display: flex; align-items: center; gap: .9rem; min-height: 52px; flex-wrap: wrap; }
  .brand { font-size: 15px; font-weight: 750; letter-spacing: -.01em; }
  .account { color: var(--ink-2); font: inherit; font-size: 12.5px; }
  select.account { height: 28px; border: 1px solid var(--line-strong); border-radius: 6px; background: var(--surface); padding: 0 .4rem; }
  .runinfo { display: inline-flex; align-items: center; gap: .4rem; color: var(--ink-3); font-size: 12.5px; }
  .followup { display: inline-flex; align-items: center; gap: .35rem; margin-left: .3rem; }
  .replay { padding: 0 5px; border: 1px solid var(--line-strong); border-radius: 4px; font-size: 11px; color: var(--ink-3); }

  .btn { display: inline-flex; align-items: center; gap: .4rem; white-space: nowrap; height: 30px; padding: 0 .8rem; border: 1px solid var(--line-strong); border-radius: 7px; background: var(--surface); color: var(--ink); font: inherit; font-size: 12.5px; font-weight: 600; text-decoration: none; cursor: pointer; }
  .btn:hover:not(:disabled) { border-color: var(--ink-4); }
  .btn.primary { border-color: var(--ink); background: var(--ink); color: #fff; }
  .btn.primary:hover:not(:disabled) { background: #2a3445; }
  .btn:disabled { opacity: .45; cursor: default; }
  .quiet { height: 28px; padding: 0 .55rem; border: 0; border-radius: 6px; background: none; color: var(--ink-3); font: inherit; font-size: 12.5px; font-weight: 550; text-decoration: none; cursor: pointer; display: inline-flex; align-items: center; }
  .quiet:hover:not(:disabled), .quiet[aria-expanded='true'] { background: var(--sunken); color: var(--ink); }
  .quiet:disabled { opacity: .45; cursor: default; }
  button:focus-visible, a:focus-visible, select:focus-visible { outline: 2px solid var(--focus); outline-offset: 1px; }

  .rundetails pre { max-height: 24rem; overflow: auto; padding: .7rem; border-radius: 6px; background: var(--sunken); font: 11.5px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; }

  .banner { margin: 0 0 .7rem; padding: .5rem .8rem; border-radius: 8px; background: var(--sunken); color: var(--ink-2); }
  .banner.warn { background: var(--warn-bg); color: var(--warn); }
  .banner.signin { display: flex; align-items: center; gap: .8rem; padding: .7rem .9rem; font-weight: 600; }
  .banner.signin .btn { text-decoration: none; }
  .banner a, .linkish { color: inherit; font: inherit; font-weight: 650; background: none; border: 0; padding: 0; text-decoration: underline; cursor: pointer; }

  /* Section identity. Each section has its own hue so the page reads as distinct
     areas at a glance; hues stay within their outcome family (blues keep mail as
     TODO, amber asks you, teal archives, reds clear). */
  .needs_action { --sec: #2a56d6; }
  .worth_reading { --sec: #6a48d4; }
  .decision { --sec: #b56a00; }
  .show_me { --sec: #c0367a; }
  .archive { --sec: var(--archive); }
  .trash { --sec: var(--trash); }
  .reviewed { --sec: var(--ink-4); }
  .attend { --zone: #2a56d6; }
  .clear { --zone: var(--archive); }
  .done { --zone: var(--ink-4); }

  /* Overview: the review's shape in one strip, widths proportional to mail. */
  .overview { display: flex; gap: .8rem; margin: 0 0 .8rem; }
  .ozone { display: flex; flex-direction: column; gap: .2rem; min-width: max-content; flex-basis: 0; }
  .ozone.done { flex: 0 0 auto; }
  .olabel { font-size: 10.5px; font-weight: 750; letter-spacing: .07em; text-transform: uppercase; color: var(--ink-3); }
  .osegs { display: flex; gap: 4px; }
  .seg { position: relative; display: flex; align-items: baseline; justify-content: flex-start; gap: .45rem; flex-basis: auto; min-width: max-content; height: 36px; padding: 8px .75rem 0;
    border: 0; border-radius: 9px; background: color-mix(in srgb, var(--sec) 13%, var(--surface)); color: color-mix(in srgb, var(--sec) 75%, var(--ink)); font: inherit; text-align: left; cursor: pointer; overflow: hidden; transition: background .15s; }
  .seg:hover { background: color-mix(in srgb, var(--sec) 22%, var(--surface)); }
  .seg .sn { font-size: 17px; font-weight: 800; line-height: 1; font-variant-numeric: tabular-nums; }
  .seg .st { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; font-weight: 650; }
  .seg .bar { position: absolute; left: 0; right: 0; bottom: 0; height: 3px; background: color-mix(in srgb, var(--sec) 25%, transparent); }
  .seg .fill { display: block; height: 100%; background: var(--sec); transition: width .2s; }
  .seg.complete { background: var(--sec); color: #fff; }
  .seg.complete .bar { background: transparent; }
  .seg.reviewed { padding-inline: 1rem; }

  /* Zones and section cards. */
  .zone { margin: 0 0 1.1rem; }
  .zonehead { display: flex; align-items: center; gap: .55rem; margin: 0 0 .45rem; padding: 0 .1rem .3rem; border-bottom: 2px solid var(--zone); flex-wrap: wrap; }
  .zonehead h2 { margin: 0; font-size: 17px; font-weight: 800; letter-spacing: -.015em; color: var(--ink); }
  .zonehead .zn { font-size: 17px; font-weight: 400; color: var(--ink-3); font-variant-numeric: tabular-nums; }
  .zonehead .zhint { color: var(--ink-3); font-size: 12.5px; }
  .zonehead .btn { height: 26px; }
  .zonehead .btn { align-self: center; }
  .zonehead .progress { font-size: 12.5px; }
  .zaccept { border-color: var(--zone); color: var(--zone); }
  .zaccept:hover:not(:disabled) { background: var(--zone); border-color: var(--zone); color: #fff; }

  .sheet { border: 1px solid var(--line); border-radius: 10px; background: var(--surface); overflow: clip; }
  .placeholder, .welcome { padding: 2rem 1.5rem; color: var(--ink-3); }
  .placeholder { display: flex; align-items: center; gap: .6rem; }
  .welcome h2 { margin: 0 0 .4rem; font-size: 17px; color: var(--ink); }
  .welcome p { max-width: 60ch; margin: 0 0 1.1rem; line-height: 1.55; color: var(--ink-2); }
  .ctas { display: flex; align-items: center; gap: .6rem; }

  .section { margin: 0 0 .55rem; border: 1px solid color-mix(in srgb, var(--sec) 22%, var(--line)); border-left: 6px solid var(--sec); border-radius: 10px; background: var(--surface); overflow: clip;
    box-shadow: 0 1px 2px rgb(24 32 44 / 5%); }
  .band {
    position: sticky; top: 0; z-index: 5;
    display: flex; align-items: center; gap: .6rem;
    min-height: 36px; padding: 0 .6rem 0 .8rem;
    background: color-mix(in srgb, var(--sec) 11%, var(--surface));
    border-bottom: 1px solid color-mix(in srgb, var(--sec) 20%, var(--line));
  }
  .band h3 { margin: 0; font-size: 14.5px; font-weight: 750; letter-spacing: -.01em; color: color-mix(in srgb, var(--sec) 70%, var(--ink)); white-space: nowrap; }
  .band .n { min-width: 1.6em; padding: 1px 7px; border-radius: 999px; background: var(--sec); color: #fff; font-size: 12px; font-weight: 750; text-align: center; font-variant-numeric: tabular-nums; }
  .band .hint { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: color-mix(in srgb, var(--sec) 35%, var(--ink-3)); font-size: 12.5px; }
  .section :global(.row:first-of-type) { border-top: 0; }
  .progress { color: var(--ink-3); font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .section.complete .band .progress { color: var(--sec); font-weight: 700; }
  .bulk, .minibulk { --c: var(--ink-2); flex-shrink: 0; height: 25px; padding: 0 .75rem; border: 1px solid color-mix(in srgb, var(--c) 45%, transparent); border-radius: 7px; background: var(--surface); color: var(--c); font: inherit; font-size: 12.5px; font-weight: 650; cursor: pointer; white-space: nowrap; }
  .bulk:hover, .minibulk:hover { background: var(--c); border-color: var(--c); color: #fff; }
  .bulk.label_todo, .minibulk.label_todo { --c: var(--todo); } .bulk.agreed { --c: var(--ink); } .bulk.archive, .minibulk.archive { --c: var(--archive); } .bulk.trash, .minibulk.trash { --c: var(--trash); }
  .minibulk { height: 22px; padding: 0 .55rem; font-size: 11.5px; }

  .group { display: flex; align-items: center; gap: .5rem; padding-right: .7rem; border-top: 1px solid var(--line); background: color-mix(in srgb, var(--sec) 4%, var(--surface)); }
  .band + .group { border-top: 0; }
  .group.look { background: var(--warn-bg); }
  .group.look .gtitle, .group.look .gicon { color: var(--warn); }
  .grouphead { display: flex; align-items: center; gap: .45rem; flex: 1; min-width: 0; height: 28px; padding: 0 0 0 .75rem; border: 0; background: none; color: var(--ink-2); font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
  .grouphead:hover .gtitle { color: var(--ink); }
  .chev { display: flex; width: 12px; color: var(--ink-4); transform: rotate(90deg); transition: transform .15s; }
  .shut .chev { transform: none; }
  .gicon { display: flex; color: var(--ink-3); margin-left: .45rem; }
  .gtitle { font-weight: 700; color: var(--ink-2); }
  .grouphead .n { color: var(--ink-3); font-variant-numeric: tabular-nums; }
  .grouphead .hint { color: var(--ink-4); font-size: 12px; white-space: nowrap; }
  .names { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink-3); font-size: 12px; }
  .names::before { content: '— '; color: var(--ink-4); }

  .allclear { display: flex; align-items: center; gap: .7rem; margin-bottom: 1.2rem; padding: 1.2rem 1rem; color: var(--done); }
  .allclear div { color: var(--ink-2); }
  .allclear strong { color: var(--ink); }

  .rundetails { margin: .7rem 0 0; color: var(--ink-4); font-size: 12px; }
  .rundetails summary { cursor: pointer; width: max-content; }

  .applybar {
    position: sticky; bottom: .6rem; z-index: 10;
    display: flex; align-items: center; gap: 1rem;
    margin-top: .8rem; padding: .55rem .6rem .55rem .9rem;
    border: 1px solid var(--line-strong); border-radius: 10px;
    background: color-mix(in srgb, var(--surface) 92%, transparent);
    backdrop-filter: blur(8px);
    box-shadow: 0 6px 24px -12px rgb(24 32 44 / 35%);
  }
  .applybar .count { padding: 0; border: 0; background: none; font: inherit; color: var(--ink-2); white-space: nowrap; font-variant-numeric: tabular-nums; }
  button.count { cursor: pointer; text-decoration: underline dotted var(--ink-4); text-underline-offset: 3px; }
  button.count:hover { color: var(--ink); }
  .applybar .count strong { color: var(--ink); font-size: 14px; }
  .tally { display: flex; gap: .8rem; flex-wrap: wrap; }
  .t { display: inline-flex; align-items: center; gap: .3rem; color: var(--ink-2); font-size: 12px; font-weight: 550; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .t i { width: 8px; height: 8px; border-radius: 2px; background: var(--c); }
  .t.label_todo { --c: var(--todo); } .t.archive { --c: var(--archive); } .t.trash { --c: var(--trash); } .t.leave { --c: var(--leave); } .t.done { --c: var(--done); }
  .keys-wrap { position: relative; }
  .keys { position: absolute; right: 0; bottom: calc(100% + .6rem); width: 17rem; padding: .7rem .9rem; border: 1px solid var(--line-strong); border-radius: 8px; background: var(--surface); box-shadow: 0 8px 28px -10px rgb(24 32 44 / 35%); color: var(--ink-2); font-size: 12px; }
  .keys p { margin: .25rem 0; }
  .keys .legend { color: var(--ink-3); }
  kbd { display: inline-block; min-width: 1.2em; margin-right: .2rem; padding: 0 .3rem; border: 1px solid var(--line-strong); border-bottom-width: 2px; border-radius: 4px; background: var(--paper); font: 600 11px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; text-align: center; color: var(--ink); }

  .notice { position: fixed; left: 50%; bottom: 5.2rem; z-index: 20; transform: translateX(-50%); display: flex; align-items: center; gap: .8rem; max-width: min(40rem, calc(100vw - 2rem)); padding: .55rem .6rem .55rem .9rem; border-radius: 8px; background: var(--ink); color: #fff; box-shadow: 0 10px 30px -10px rgb(24 32 44 / 50%); font-size: 12.5px; }
  .notice.error { background: #8f1d33; }
  .notice .close { border: 0; background: none; color: inherit; font-size: 16px; line-height: 1; cursor: pointer; opacity: .7; }
  .notice .close:hover { opacity: 1; }

  .spinner { width: 12px; height: 12px; border: 2px solid var(--line-strong); border-top-color: var(--focus); border-radius: 50%; animation: spin .8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .spinner { animation-duration: 3s; } .chev, .seg .fill, .seg { transition: none; } }

  @media (max-width: 1000px) {
    main { --who-width: 9.5rem; }
    .band .hint, .grouphead .hint { display: none; }
    .runinfo { order: 5; flex-basis: 100%; margin-top: -.6rem; padding-bottom: .5rem; }
  }
  @media (max-width: 720px) {
    .top { gap: .5rem; padding: .4rem 0; }
    .runinfo { margin-top: 0; }
    .overview { overflow-x: auto; scrollbar-width: none; margin-inline: -1rem; padding-inline: 1rem; }
    .ozone { flex-shrink: 0; }
    .zonehead .zhint { display: none; }
    .applybar { flex-wrap: wrap; gap: .5rem; }
    .applybar .btn.primary { flex: 1; justify-content: center; }
    .tally, .keys-wrap { display: none; }
    .names { display: none; }
  }
</style>
