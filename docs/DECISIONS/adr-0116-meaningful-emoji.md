# ADR-0116 — Meaningful title markers only (Phase 85)

**Status:** Accepted (2026-12-14)
**Deciders:** Nova (owner order 2026-12-14)

All 20 recent posts carried an opening emoji and 14 were 🔵, because
the rewrite schema requires one internal category. That category stays
stored for scheduling/provenance, but the renderer no longer prints it
generically. Only real signals render: 🚨 for the already-guarded
decisive category when official/confirmed, 🏆 for award/win, and 🆓
when the good-news category explicitly says free. 🎬 remains on the
trailer link and the 👾 footer is unchanged.

App 1.81.0, schema 17, no migration, crons/quiet hours unchanged.
