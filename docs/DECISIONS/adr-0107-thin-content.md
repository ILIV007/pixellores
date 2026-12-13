# ADR-0107 — Thin-content evidence floor + 8B repair (Phase 76)

**Status:** Accepted (2026-12-13)
**Deciders:** Nova (owner «تایید» 2026-12-13 20:52 Tehran, base v1.71.0)

## Evidence

Live 82–479 char items reached AI on a headline: enrichment was
Exa-first, every failure reason was discarded, and a 512 KiB cap cut
real article pages off. Stored thin drafts could still auto-publish.
The 8B's near-miss output fell straight through to the 70B, and
Nintendo Life's `/feeds/latest` never polled successfully.

## Decision

- One shared 800-char evidence floor (`EDITORIAL_EVIDENCE_MIN_CHARS`):
  enrichment acceptance, the pre-AI gate and the auto gate all judge
  the same bound. Still thin after enrichment is a permanent
  `editorial_thin_evidence` dead-letter with ZERO AI calls and no
  negative-cache row, so a transient fetch failure blacklists nothing.
- Enrichment order: direct article fetch first (free; HTTPS, own host
  and its www twin only, validated redirects, 2 MiB cap), then
  KV-cached Exa, then Exa. Every failure logs a stable reason code
  only. Direct fetch runs whenever the enrichment flag is on; the Exa
  client exists only when the key is present.
- Stored drafts are rechecked at the auto gate, bridge and scheduler
  (`auto_approved` only — human paths untouched), so no pre-Phase-76
  thin draft publishes automatically. Minor geek talk is filtered;
  one shared verbatim-and-related quote validator; draft prompt v7
  (`pixel-news-draft-v7`) must answer the headline's promise (winner
  names, composer, date/price) from evidence or not promise it.
- Infra: Nintendo Life official `/feeds/news` with bounded status in
  `last_error` (seed only fills a missing row, so live D1 still needs
  the narrow `config_json` endpoint update at ship time — not done
  here); 8B output normalization with rejection codes and ONE cheap
  8B repair before the 70B, each attempt settled independently.

App 1.72.0, schema 17, no migration, no gate weakening. Natural
clean-day proof stays the gate.
