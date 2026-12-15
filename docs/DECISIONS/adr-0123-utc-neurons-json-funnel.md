# ADR-0123 — UTC neuron day + JSON funnel (Phase 92)

**Status:** Accepted (2026-12-15)
**Deciders:** Nova (owner 2026-12-15: full permission, cleaner version
style, push Pixel as far as possible)

## Diagnosis (live D1, Dec 14–15)

The neuron "undercount" was a day-boundary mismatch, not lost calls.
The ledger bucketed Tehran days; Cloudflare's free-neuron day and
Analytics are UTC. Dec 14 Tehran ledger 4,239 vs Analytics UTC 5,067:
the ~828 gap is the 20:30–22:25 UTC evening calls (10× 8B + 3× 70B in
ai_runs alone) the Tehran bucket had already rolled into Dec 15, so a
4,400 Tehran cap could never guarantee a <5,000 UTC day. 70B token
rates match Analytics exactly (2,757.6); settlement uses reported
`usage.neurons`. ai_runs still misses ~17 billed Dec 14 calls
(authorizations ≈ Analytics 87, rows 70) — fenced observability, not
budget; recorded honestly, not fixed blind. The one truly unbudgeted
call was the Test AI probe.

8B invalids Dec 14–15: 52 (29 malformed_json incl. repairs, 22
schema_mismatch, 1 unknown evidence); 9 malformed hit the 1,024-token
bound. The raw summary schema capped 1,000 chars while the prompt
demands 100–200 Persian words (~1,400). Gemini Dec 15: 22 invalid vs
7 successes, coded reasons only shipped in Phase 91 (none yet — budget
spent); the numbers guard requires every claim digit-sequence the
model was never shown as a checklist, and Gemini was not in JSON mode.

Exa has no hole: Dec 14–15 drafts direct_fetch 22 (avg 2,910 chars),
none 38 (avg 3,182, only 3 under 2,000) — rich evidence, direct-first
then cached Exa already runs before the floor. No code. Providers:
9 of 10 published since Dec 12 (TorrentFreak zero); Nintendo Life 403
no bypass, GamerPower waits on the owner. Trailer code shipped Phase
84, natural proof still pending.

## Decision

- Neuron ceilings (text 4,400 + images 580 = 4,980 < 5,000) bucket on
  the UTC day; attempt caps stay Tehran. The probe pays the same
  ceiling. No cap raised.
- One balanced JSON object is extracted from prose/fences for draft,
  rewrite and inbound parsers; content unaltered, strict schemas and
  every guard unchanged. Raw summary bound 1,600 (rewrite output stays
  1,000).
- Gemini JSON mode (`responseMimeType`), rewrite v10 names the required
  claim numbers up front. Phase 91 guard feedback kept.
- Version style (owner): 1.87.0 is 1.4.87; this ship is 1.4.88. No app
  semver comparison exists (only the zod gate), check-versions unchanged.

Left for next phases: AI budget pacing across the day (Dec 15 spent
35× 8B + 11× 70B in the first morning hour, starving daytime news),
the ~17 missing ai_runs rows, coded Gemini invalid data, clean-day /
Exa-rescue / trailer / TorrentFreak natural proof.

App 1.4.88, schema 17, no migration, crons unchanged.
