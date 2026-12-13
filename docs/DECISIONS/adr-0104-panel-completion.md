# ADR-0104 — Site/panel completion (Phase 73)

Status: implemented (app 1.69.0, schema 17, no migration).

## Gap list vs combined/v2 design (audited in code)

Already present and kept: bot dashboard/mode/cap/event/schedule/drafts/
posts/manual/providers/AI/settings/stats/admins/debug/help, PV ready post
Cancel/Send Now, stock manual provider/category (ADR-0085 deliberate:
oldest ready, approval never bypassed), practical /menu + 🌐 Site Web App,
bot Auto-post On/Off, pins/retention/housekeeping, inbound AI-admin.
Inbound E2E (preview/approve/reject/edit/photo/rich/dedupe) and pins/
housekeeping were already real-D1 tested; no duplicate suites added.

Gaps/bugs fixed: web "Bot ON/OFF" actually flipped MODE (losing safe-auto
on restore) — now the real Auto-post switch, owner/chief-editor only;
safe-auto missing on web; inline styles blocked by `style-src 'self'`
(preview/widths) — CSS classes; yellow theme was flat — pixel checker,
square pixel borders, mobile rows; manual listed/triggered disabled
providers and claimed a pipeline run it does not do — enabled only, honest
copy (Force tick runs pipeline); duplicate fake Test-all button removed;
no rewrite options/provenance/pacing/resources view.

## Fix

- Ready-draft re-rewrite (web Queue): closer shape + Iran toggle, distinct
  manual job per tap, existing Gemini-Soul handler only, from preserved
  raw text, READY-only so it cannot race a send, 2-attempt budget per
  manual request, flag/role fail-closed. Iran angle is grounded-only
  (never invent price/access/filtering; add nothing if unsupported).
  Rewrite block/report records status/model/prompt/Soul/attempts/time/
  reason/shape/Iran/manual. Workers AI never rewrites.
- Stats provenance, manual screen only, capped lists: today's budgets +
  neuron caps (D1 rows honestly Cloudflare analytics, not stored), recent
  drafts gate/rewrite/Exa/fact-check/quote, intake lane/filter/trailer,
  duplicates, quality rejections, media 7d, publication/job failures.
  Intake reasons were never persisted: deterministic classifier/filter
  verdicts are re-derived from stored fields and labelled `derived`
  (coverage assumed 1, so a coverage hold can read differently live).
  No URLs/raw JSON/secrets in the API shape.
- Schedule: capped-day pacing slots, unlimited AUTO stated as backlog
  gap with no fixed slots, next pending run-after. Providers show
  interval/budget/policy/trust/last success/error + enabled state.

## Preserved / blockers

Pipeline, resources (no cron/query added; panel reads are manual+capped),
quiet hours, AUTO unlimited, 3 lanes, freshness/media/Soul/providers,
ADMIN_MANAGE_ENABLED=false, inbound gate unchanged (owner decision),
no manual channel post by Nova. Phone test + real inbound post remain
owner steps; discussion group, @pixellort, OD-009/010/015/019 unchanged.
