# ADR-0108 — Rewrite recovery + content completeness (Phase 77)

**Status:** Accepted (2026-12-14)
**Deciders:** Nova (owner order 2026-12-14 11:13 Tehran, base v1.72.0)

## Evidence

A Gemini Soul rewrite that failed after 2 attempts was terminal:
bridge, sweep and gate all skipped the draft forever, and the
deterministic job id blocked any new job. Completeness loss was at
Workers AI extraction — 4000 chars of evidence (63GB, DLC, eight
packs, lighter 2x VRAM, Reforged) became 3 generic claims — and a
rewrite verdict invented a flagship-GPU requirement absent from
evidence. Supply that morning was genuinely thin; poll, caps, floor,
pacing and neurons were not binding.

## Decision

- One shared `isRewriteRecoveryDue`: recoverable failures
  (`deadline_exceeded`, `provider_unavailable`, `circuit_open`,
  `budget_store_error`) retry up to 5 total attempts, backoff
  30m/1h/2h from `failedAtMs`, a new job per round
  (`recovery/<attempts>`). Safety/auth/input/manual stay terminal.
  Bridge freshness → gate → rewrite order unchanged; never raw
  publish; circuit/budget-store orphans fixed.
- Draft prompt v8 (`pixel-news-draft-v8`): concrete-fact checklist,
  4–7 claims, related-list exclusion. Rewrite prompt v6
  (`pixel-news-rewrite-v6`): mandatory claims checklist, no inferred
  requirements or filler.
- Deterministic exact digit-token guard both directions
  (`claim_number_dropped` / `number_not_in_raw`), Persian digits
  folded. No supply code change.

App 1.73.0, schema 17, no migration, no gate weakening. Natural
recovery proof stays the gate.
