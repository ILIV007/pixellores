# ADR-0121 — Owner live-test fixes (Phase 90)

**Status:** Accepted (2026-12-15)
**Deciders:** Nova (owner live test 2026-12-15: footer not quoted,
links quoted, Edit button useless, no globe on Site, commands on `/`,
Approval does not switch, manual post does not work)

Live evidence, read narrowly: two inbound previews that morning
(rich + classic, both rejected); D1 mode `auto` untouched and NO
`panel.toggle_approval` token minted that day; the manual tap approved
the freshest ready draft, whose rewrite job parked on the daily AI
budget (`job_budget_parked`) with no publication — 35 ready, 1
rewritten. `getMyCommands` was empty; the menu button was `🌐 Site`.

Fixes: the inbound footer carries a real blockquote entity (classic
HTML already quoted it; rich printed it plain), in preview and channel.
A line carrying a hidden text_link or a bare URL renders as a
blockquote with the link tappable inside; editorial inline game links
are a different render and untouched. The preview Edit button and its
token are gone ([Publish, Reject]; editing the source message still
re-runs the pipeline, old Edit tokens still answer). Site has no globe
in panel strings or the live menu button. The Approval switch moves to
the MAIN menu with its ON/OFF state on the button and in the toast —
it only existed on the Schedule screen, which no menu button reaches,
and ✅ Approve only lists drafts; the audited mode store, cap and
auto-post are untouched, editors still denied. Manual selection takes
a rewritten ready draft first and never a terminally failed rewrite,
and a pending rewrite answers as a visible message, not a toast alone.

Telegram has ONE native menu button: web_app Site stays beside the
keyboard, and the command list is registered with `setMyCommands`, so
typing `/` offers the commands. Both native buttons at once do not
exist; this is the exact equivalent. App 1.86.0, schema 17, no
migration, crons unchanged. Natural proof: the owner's phone retest.
