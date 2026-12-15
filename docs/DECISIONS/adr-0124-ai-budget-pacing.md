# ADR-0124 — AI budget pacing (Phase 93)

**Status:** Accepted (2026-12-15)
**Deciders:** Nova (owner 2026-12-15: full permission, push Pixel as
far as possible)

## Diagnosis (live D1, Dec 15)

Neurons 4,237/4,400 (61 charges), Gemini 34/34 effective — Phase 92:
35x 8B + 11x 70B in the first morning hour, daytime news starved.
READY 35 (1 rewritten), 18 prepare + 12 rewrite jobs parked to
tomorrow. Root causes in code: AUTO unlimited makes the ADR-0097
draft-allowance pacing a no-op, so the AI budget was the only,
unpaced bound; dispatch ordered `run_after ASC` with priority a mere
tie-break, so old backlog always beat rewrites and fresh news; every
budget denial parked until next day. ai_runs gap and 8B truncation:
no new evidence since Phase 92 (budget spent; Dec 15 malformed 8B
averaged 663 output tokens, not the 1,024 bound) — not fixed blind.

## Decision

- Cumulative paced ceiling over the 19 active hours (07:00-02:00
  Tehran) with a 3h burst lookahead, applied where the budget is
  charged: Workers AI text neurons (UTC bucket; 695 at 07:00, 2,316
  at 14:00, full 4,400 from 23:00) and autonomous Gemini rewrites
  (Tehran bucket incl. its 00:00-02:00 tail; 9/34 at 07:00, full from
  21:00). Unused share rolls forward by construction; the remainder
  is usable well before close. Inbound and manual regeneration are
  never paced. Resource pacing only: AUTO post count unlimited, caps
  and quality gates unchanged.
- A paced denial (day still has room, proven by readback; ambiguity
  stays the day-park) retries the SAME window in 30-59 min staggered
  by job id. No real provider call = no ai_runs row and the claim
  attempt is refunded, so pacing can never dead-letter a job; a real
  call already recorded keeps its attempt. Failed-draft recovery
  keeps its existing attempt caps and backoff.
- Dispatch is priority-first: rewrites 60 (converting READY beats
  making more drafts), fresh news (<=6h) 55, backlog/recovery 50,
  ingestion 40. Existing rows keep 50.

Left: natural proof (a full paced day, daytime fresh post), the
ai_runs gap, coded Gemini invalid data, clean-day/Exa/trailer proof.

App 1.4.89, schema 17, no migration, crons unchanged.
