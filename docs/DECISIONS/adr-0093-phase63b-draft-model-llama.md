# ADR-0093 — Draft model switch: Llama replaces gemma/qwen (ai-policy-v2.5)

**Status:** Accepted (2026-12-06, Phase 63b — follow-up to ADR-0092)
**Deciders:** Nova (coordinator, owner standing grant 2026-12-05)
**Context:** ADR-0092 (Phase 63) corrected the draft architecture (Workers AI
drafts, Gemini edits) and fixed the allowance starvation. After the v1.56.0
ship, the live verification exposed the NEXT stall: drafting itself never
produces a draft.

## Live evidence (Dec 6, 2026 — Phase 63 verification)

After the v1.56.0 deploy + stale-breaker reset, the drain created 4 draft
jobs and the queue consumer ran them. The first 3 Workers AI `news_draft`
attempts ALL failed `provider_unavailable` at ~22–28 s — NOT a deadline
(the per-attempt deadline is 30 s, the wall 60 s). The breaker re-opened
(6 consecutive failures).

A live REST probe of the REAL v5 prompt (4070-char system prompt + the
Fortnite evidence) proves the root cause:

| Model                               | max_tokens                       | Result                                           | Time      |
| ----------------------------------- | -------------------------------- | ------------------------------------------------ | --------- |
| gemma-4-26b-a4b-it                  | 1024                             | `finish: length`, content EMPTY                  | 22.5 s    |
| gemma-4-26b-a4b-it                  | 2048                             | `finish: length`, content EMPTY                  | 45.3 s    |
| qwen3.8-27b                         | 1024                             | `finish: length`, content EMPTY                  | 59.5 s    |
| qwen3.8-27b                         | 1024 + `/no_think`               | `finish: length`, content EMPTY                  | 29.4 s    |
| qwen3.8-27b                         | 1024 + `enable_thinking: false`  | `finish: length`, content EMPTY                  | 28.6 s    |
| gemma-4-26b-a4b-it                  | 1024, rich evidence (2428 chars) | `finish: length`, content EMPTY                  | 22.5 s    |
| gemma-4-26b-a4b-it                  | 1024 + direct-answer instruction | `finish: length`, content EMPTY                  | 22.0 s    |
| **llama-3.1-8b-instruct**           | **1024**                         | **`finish: stop`, valid JSON draft (513 chars)** | **1.9 s** |
| **llama-3.3-70b-instruct-fp8-fast** | **1024**                         | **`finish: stop`, valid JSON draft (602 chars)** | **5.1 s** |

Both v2 models are REASONING models: they draft the entire JSON inside
`reasoning_content` (3767 chars of thinking observed — the model works
through headline, summary, claims, figures in its head) and hit the
length limit with `content` EMPTY. The reasoning expands to fill ANY
budget (1024 and 2048 both empty; thin and rich evidence both empty),
so no token-budget or deadline change can fix it. The v2.2 "fix" (raise
to 2048) only made the calls slower (45 s, still empty). A direct-answer
instruction, `/no_think`, and `enable_thinking: false` are all ignored.

The same v5 prompt on a SIMPLE test prompt returns content from both
models — the failure is specific to the v5 prompt's complexity (4070
chars, 8 rules, 100–200-word JSON output demand). The v5 prompt is
binding (ADR-0086 substance demands); the models are the variable.

## Decision

ai-policy-v2.5 swaps the Workers AI draft ladder to NON-reasoning Llama
models, verified live above:

- Primary: `@cf/meta/llama-3.1-8b-instruct` (Workers AI)
- Alternate: `@cf/meta/llama-3.3-70b-instruct-fp8-fast` (Workers AI)
- Same ladder on the backup account (`workers-ai-backup`).

Gemini entries are UNCHANGED (rewrite stage only — the draft service
passes `geminiAllowed: false` per ADR-0092, so Gemini never drafts).
`AI_BOUNDS` (1024 output tokens, 30 s per-attempt, 60 s wall, 3 attempts)
are UNCHANGED — Llama 3.1 8B returns a valid draft in ~2 s at 1024
tokens, so the bounds now have ample headroom.

## Consequences

- **Architecture intent preserved:** Workers AI drafts, Gemini edits
  (ADR-0092, owner order 2026-12-06). Only the Workers AI model IDs
  change. The Nov 22 binding named gemma/qwen as the draft agents; this
  ADR supersedes the model names (not the architecture) because the v2
  IDs cannot produce a draft on the v5 prompt at all — zero drafts in
  five days is the evidence.
- **Quality:** Llama 3.1 8B is a smaller model than gemma-4-26b; its raw
  Persian extraction may be rougher. That is acceptable by design: the
  draft stage is RAW extraction only, and the Gemini Soul rewrite fixes
  and organizes the text afterwards. The fact guard + auto-gate still
  judge every draft before it can publish.
- **Speed/cost:** ~2 s per draft (vs ~22 s empty) — the 60 s wall now
  comfortably covers primary + alternate + a retry. Neuron cost stays
  well under the free cap.
- **Tests:** the allowlist pins, ladder-order pins, and the test-ai
  probe toast move to the Llama IDs; the v2 gemma/qwen IDs gain a
  "rejected" test. No other behavior changes.
- **Version:** 1.57.0 (app), schema stays 15.
