# ADR-0112 — Parked lanes + default-off tools source (Phase 81)

Status: decided, docs only. No code, seed, D1, or source-state change.
Nothing below is enabled. App 1.77.0, schema 17.

## Why

The 2026-12-14 readiness reconciliation (#6/#7/#67) found machinery that
reads as done but has no production caller or no data: the watchlist
refresh, the entity catalog (D1 `entities=0`, `story_entities=0`), and
P0. Parking them formally is cheaper and more honest than wiring lanes
no content need has asked for. Deleting the code is not part of this:
the tables are migrated, the tests keep it compiling, and removal would
be a large diff for zero runtime gain.

## Parked: watchlist refresh (#7)

`src/application/watchlist/refresh-service.ts` and
`src/domain/watchlist/watchlist-rules.ts` have no caller in `src/`
(tests only). Their inputs do not exist lawfully today: no Steam key,
Steam charts HTML is scraping and SteamDB is banned (ADR-0103), Epic
has no documented terms, and GamerPower waits on the attribution call
below. Wiring a cron to a refresh with no lawful input is not small,
it is fake.

Revisit trigger (exact): a lawful input appears — an official/keyed
chart route, documented Epic terms, or the owner approves GamerPower
attribution — AND a content lane needs candidates from it. Then wire
one bounded caller for that input only, not the whole design.

## Parked: entity catalog / mentions (#67)

The mentions machinery (`editorial-store.ts`, `entity-mentions.ts`)
runs on every draft against an empty catalog, so mentions are always
empty. Dedup does not need it: the Phase 71 catalog-free story key
(distinctive title tokens + event class + 72h, `near-dup.ts`) is the
live dedup. Seeding and curating a catalog is ongoing editorial labor
with no shown payoff.

Revisit trigger (exact): a natural duplicate pair the catalog-free key
demonstrably misses and a catalog would have caught, or a product
surface (entity pages, per-game history) that needs mentions. A
hypothetical duplicate is not a trigger.

## Parked: P0 minting, auto-pin, Tier-V breaking (#67)

P0 is not one missing flag. The bridge is deliberately NEVER P0
(`auto-publish-bridge.ts`: "P0 stays reserved for human-flagged
very-big news"), `noteP0`/`triggerEventOnP0` have no production
caller, and `autoPinForP0` has no production caller either — the
panel toggle gates a seam nothing invokes. Real P0 needs a verified
detector, cap-bypass priority in the bridge, and the scheduler pin
call: three seams plus a false-positive policy for the highest-stakes
post class. That is not a clean default-off seam, so no flag is added
here; a flag over unwired code would be more dead code.

Revisit trigger (exact): the owner asks for breaking pins, or a clean
day shows genuinely big news delayed or dropped by cap/spacing. If
built, it ships default-off, detector evidence multi-source or
official-only, and the first natural P0 is inspected before the lane
is called proven. Until then the auto-pin toggle is inert and must
not be reported as a working feature.

## Default-off tools source (#6) — proposed, NOT applied

`github_release_watchlist` exists disabled with `repositories: []`;
the connector is registered and real (`github-releases.ts`). The list
below is a proposal for owner approval (OD-025). It is deliberately
NOT a code constant or seed change: the blueprint registry is
verbatim/do-not-touch, `repositories` is an owner watchlist key that
re-import strips (`source-registry-store.ts` R07), and the D1 row
already exists — a code copy would be dead code, the exact failure
this ADR parks. On approval it is one owner config write to that row,
source still disabled until the bar below is met.

Proposed config (5 repos, stable releases only):

```json
{
  "repositories": [
    "shadps4-emu/shadPS4",
    "PCSX2/pcsx2",
    "hrydgard/ppsspp",
    "Heroic-Games-Launcher/HeroicGamesLauncher",
    "ModOrganizer2/modorganizer"
  ],
  "includePrereleases": false
}
```

Grounding (checked 2026-12-14, real repos, stable GitHub releases,
low cadence — a release is plausibly news, not a changelog drip):

- `shadps4-emu/shadPS4` — PS4 emulator, stable v0.21.0 2026-10-30,
  roughly monthly stables beside daily prereleases
  (https://en.wikipedia.org/wiki/ShadPS4).
- `PCSX2/pcsx2` — PS2 emulator, GPL-3.0, stable every several months
  (v2.8.2, 2026-08/09), nightlies are prereleases
  (https://github.com/PCSX2/pcsx2).
- `hrydgard/ppsspp` — PSP emulator, 2.0 on 2026-12-09 after 1.20.4 in
  May (https://github.com/hrydgard/ppsspp).
- `Heroic-Games-Launcher/HeroicGamesLauncher` — Epic/GOG/Amazon
  launcher, real GitHub releases
  (https://github.com/Heroic-Games-Launcher/HeroicGamesLauncher).
- `ModOrganizer2/modorganizer` — MO2, GPL-3.0; last stable v2.5.2
  (2024-08-04) with commits into 2026, so a stable would be genuine
  news and silence costs one conditional GET
  (https://hysenlabs.com/projects/modorganizer2-modorganizer).

Excluded on cadence/shape, not quality: Vita3K (single `continuous`
tag), DuckStation (build per commit), Xenia canary/edge (daily),
GE-Proton and Playnite (near-weekly/~10-day minor bumps), DXVK
(technical point releases). Routine bumps are how a tools lane becomes
spam.

Farsi‌سازی: no repo passes the bar. Search found only a tiny
unlicensed localization workbench (`FarsiForge-dev/FarsiForge`, ~17
stars, no license shown) and a stalled fan translation blocked on
engine RTL support (`PillarFarsiGuy/PillarTranslate`). Neither has
sustained stable releases to report. Do not invent a feed; if the
owner names a Persianization team/repo, it joins OD-025 review.
Lore likewise stays honest-blocked (ADR-0103): no quality legal feed.

### Quality bar

Already enforced by existing gates: drafts and (with
`includePrereleases: false`) prereleases skipped in the connector,
download links stripped at ingest, piracy-download hard reject,
800-char evidence floor, substance/Soul gates, 48h bridge freshness,
photo-less budget (release items carry no image, so tools posts
compete for the ≤2-of-20 photo-less/regen slots — expect few posts,
by design).

NOT enforced, so enabling needs one small filter first: the classifier
has no `github.com` rule, so a release defaults to core gaming. Before
`enabled=1`: (1) owner approves the list; (2) a `github.com`
per-provider filter in `topic-filter.ts` rejects beta/RC/hotfix/
nightly/continuous titles (Heroic ships betas; whether they carry the
prerelease flag must be verified at enable time, the title rule covers
either way); (3) retune the owner-overridable interval from 900s to
3600s — 5 repos at 900s over the 19h window is ~380 requests against
the 300/day budget, while hourly (~95, conditional GET) fits and
still catches a stable before 25 newer prereleases push it off the
connector's single releases page; (4) confirm unauthenticated GitHub
rate limits from the Worker or set the optional `GITHUB_TOKEN` via the
secure route. No per-source post cap unless natural output shows one
is needed. First natural tools post is the proof, not the config.

## GamerPower — design only, no wiring

Blocker unchanged (ADR-0103): documented API, but terms require an
active attribution hyperlink wherever data is shown, against the
owner's no-source-line rule. Owner call is OD-026. If an attribution
exception for this lane only is approved, the smallest build is: one
new connector family on the existing connector contract (endpoint and
terms re-verified from GamerPower's own docs at build time, not from
memory), 100%-free offers only (discounts never enter), expiry carried
so stale offers die in the freshness gate, dedup by offer id so a
re-offer is a fresh item, the attribution hyperlink rendered only on
these posts, seed disabled, enable after a dry intake read. The parked
`refreshFreeOffers` is not required for this and stays parked unless
candidates-in-D1 is actually needed.

## Preserved

No source enabled, no D1 write, no post, no code change. Parked lanes
stop counting as done in readiness reports; each has exactly one
revisit trigger above.
