# ADR-0094 — Soul rewrite on the human-approval path + rich publish report + /start tidy

**Status:** Accepted (2026-12-06, Phase 64)
**Deciders:** Nova (coordinator, owner standing grant 2026-12-05)
**Context:** ADR-0070 (Gemini as ADMIN: the Soul rewrite stage), ADR-0086
§4 (owner order (i): Gemini rewrites ONLY gate-approved drafts, as the
last step before publish). The rewrite stage shipped in PR #31 but its
flag `AI_GEMINI_REWRITE_ENABLED` stayed OFF (default false), so NO draft
has ever been rewritten live: zero `news_rewrite` ai_runs rows, zero
rewritten drafts in D1 as of Dec 6 ~12:35.

## Live evidence (Dec 6, 2026)

The first post since Nov 28 — @pixellores msg 34, 12:25:48 Tehran Dec 6,
IGN "Ed Boon Shuts Down Mortal Kombat Reboot Rumors", short-news format,
photo present, footer correct — went out RAW from the Workers AI draft
(Llama 3.3 70B). The human-approval path (`approveAndEnqueue`, bot and
web panels) enqueues `pub:human:<draftId>` directly from the raw draft:
the auto bridge is the ONLY caller of the rewrite seam, and it never
runs in approval mode — and never runs at all while the flag is off.

The owner asked: "Did Gemini send the post WITH Soul?" and judged the
post dry, "no human energy" — its summary says the same thing twice in
2 sentences — and the publish report bad: the plain `✅ Published`
report is one line (`12:25 · #34 · pub:human:eddr_9407...`).

## Decision

### 1. Soul rewrite on the human-approval path

- One shared gate, `ensureSoulRewriteForHumanApproval` (new module
  `src/application/editorial/human-approval-soul-gate.ts`), runs AFTER
  the fenced human transition and BEFORE the outbox enqueue in ALL
  THREE human-approval enqueue sites (bot `approveAndEnqueue` —
  draft Approve, draft Publish, Manual trigger; web
  `approveAndEnqueue` — Manual trigger; web `approveDraft` — queue
  Approve). While the flag is on:
  - draft `rewrite.status = 'rewritten'` ⇒ enqueue as today;
  - `'failed'` ⇒ refuse with a toast, never enqueue (human review);
  - anything else ⇒ enqueue the rewrite job (idempotent per draft)
    and return `rewrite_pending`: NO publication is enqueued this tap.
- The rewrite handler accepts `approved` (and `auto_approved`) drafts
  now, not only `ready` — the draft stays `approved` while it waits,
  and the job must run on it. Terminal states stay excluded.
- The human-approval sweeper (`src/application/publishing/
human-approval-sweep.ts`, run by the bridge tick in every
  non-paused mode) closes the loop: `approved` drafts with no
  publication row get `pub:human:<draftId>` enqueued once rewritten
  (and join the Link 4.5 READY preview, so the owner sees the Soul
  text with Send Now / Cancel or Publish / Reject before the scan
  publishes); waiting publications whose draft is un-rewritten get
  their rewrite job ensured. A failed rewrite is never enqueued.
- The send-terminal guard (scheduler `sendClaimed`, threaded
  `rewriteRequired` at all three scheduler construction sites):
  while the flag is on, a draft whose Soul rewrite has not landed is
  NEVER sent raw — the claim releases to a 10-minute retry-wait
  (`rewrite_pending`, attempt-bounded, then dead-letter), before the
  cap check and the send-started marker. It covers BOTH send entries
  (scan and `publishOne`), so a publication enqueued by a direct D1
  write cannot slip a raw post out either. Album content documents
  are exempt (no editorial rewrite block exists for them).
- The rewrite is REUSED, not rebuilt: the existing Gemini-only
  `createAiRewriteService` + `editorial.rewrite_draft` handler +
  rewrite prompt v2 (PR #31 / PR #55). The rewrite REORGANIZES (the
  Soul voice: informed, fast, precise Persian gamer — clean street
  slang + mild irony), which is what fixes the dryness AND the
  repeated sentence; the claim-preservation guard still applies.
- `AI_GEMINI_REWRITE_ENABLED` ships `"true"` in the preview env
  (wrangler.jsonc): the flag was the kill-switch awaiting a proven
  live rewrite, and this phase IS the go-live — the live verification
  below is the proof ADR-0070 §10 requires. The auto bridge's seam
  activates with it, as designed (gate-approved drafts only).

### 2. Rich publish report

The plain one-line report is replaced by a rich `sendRichMessage`
report (`sendPublishedReport` in `ready-post-service.ts`, one builder
shared by the tick's Link 5 and the web manual publish): the post's
HEADLINE (bold), the POST LINK (`https://t.me/pixellores/<id>` as a
URL span), and a table of practical details — source name, format
(short news / main post, from the latest gate verdict), published
time (Tehran date + time), photo present yes/no (from the media
usages), today's count vs the AUTO cap, and why it published
(auto gate / human approval / manual trigger) — plus the publication
id as a code footer. A rich failure falls back to the same content
as one plain text envelope. Best-effort as before: a failed report
never fails the publish.

### 3. /start tidy (owner follow-up, same phase)

The welcome page carried the duplicated 👾 (title AND version line),
the version number, provider counts, tick interval, cap, and a
five-command list. It is now three lines — title (the ONE 👾),
tagline ("Soul-voiced gaming news for @pixellores"), how to open the
dashboard ("/menu — everything lives there.") — plus the existing
language + dashboard buttons. The removed strings are DELETED
(interface + EN + FA + render), not left dead: the version already
shows on the dashboard / stats / health screens, provider counts on
Providers, cap on the dashboard — the details moved where they
belong by already being there.

## Consequences

- **Hard rule, enforced at the terminal:** no raw post ships while
  the flag is on — the gate, the sweeper, AND the send guard agree.
  If Gemini is down, the post defers honestly (`rewrite_pending`,
  visible in the publication row and the scan report); the rewrite
  job's own quota deferral (midnight) and bounded retries apply.
- **Timing unchanged:** a human-approved publication still rides P1
  (30–90 min latency from enqueue) in auto mode; the READY preview
  gives the owner a Send Now fast path. 48h freshness, ag2 /
  short-news gate, photo-mandatory at send, AUTO cap, and scheduler
  timing are untouched.
- **Approval mode:** an Approve tap on an un-rewritten draft now
  answers "rewrite running" and the READY preview arrives once the
  rewrite lands (Publish / Reject) — the owner approves the FINAL
  Soul text, instead of the post publishing a Soul text they never
  saw. An already-rewritten draft still publishes immediately, as
  today.
- **Known gaps, unchanged:** the rewrite handler's midnight deferral
  is still clamped to 1h by the engine (ADR-0083's follow-up); the
  PR #51 counting gap stands.
- **Tests:** handler acceptance of `approved` / `auto_approved`;
  gate defers + sweeper converges + guard defers raw rows (new
  integration file `tests/integration/phase64-soul-rewrite-report.test.ts`);
  rich-report blocks captured verbatim; /start renders three lines.
- **Version:** 1.58.0 (app), schema stays 15, no migration.
