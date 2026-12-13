import migration0001 from '../../migrations/0001_initial_schema.sql?raw';
import migration0002 from '../../migrations/0002_telegram_update_lifecycle.sql?raw';
import migration0003 from '../../migrations/0003_job_dlq_delivery.sql?raw';
import migration0004Candidate from '../../migrations/0004_source_poll_ownership.sql?raw';
import migration0005 from '../../migrations/0005_admin_post_pipeline.sql?raw';
import migration0006 from '../../migrations/0006_admin_post_editorial_source.sql?raw';
import migration0007 from '../../migrations/0007_inbound_pipeline.sql?raw';
import migration0008 from '../../migrations/0008_live_watchlists.sql?raw';
import migration0009 from '../../migrations/0009_post_management_near_dup.sql?raw';
import migration0010 from '../../migrations/0010_soul_versioning.sql?raw';
import migration0011 from '../../migrations/0011_autonomous_soul_stamp.sql?raw';
import migration0012 from '../../migrations/0012_ai_image_provenance.sql?raw';
import migration0013 from '../../migrations/0013_bridge_gate_progress.sql?raw';
import migration0014 from '../../migrations/0014_dlq_resurrection.sql?raw';
import migration0015 from '../../migrations/0015_gate_outcome_eligible_short.sql?raw';
import migration0016 from '../../migrations/0016_gate_outcome_deferred.sql?raw';
import migration0017 from '../../migrations/0017_resource_indexes.sql?raw';
import migration0002Synthetic from '../fixtures/migration-0002-synthetic.sql?raw';

/**
 * TEST INFRASTRUCTURE — migration application helper for the workerd test
 * environment (Phase 1A).
 *
 * This module is NOT part of the shipped worker. It exists only to
 * materialize the schema inside the vitest/workerd D1 test environment.
 * REMOTE/production migration bookkeeping remains the exclusive
 * responsibility of `wrangler d1 migrations` commands and their
 * `d1_migrations` table, which this helper intentionally never touches
 * (ADR-0019).
 *
 * Design (future-safe, incremental):
 * - Every migration descriptor carries its TARGET schema version.
 * - The currently applied APPLICATION schema version is read safely from
 *   `schema_metadata` (0 when the table/row does not exist yet).
 * - Only migrations with a version GREATER than the observed version are
 *   applied, in strict ascending order — so a database at an older version
 *   (e.g. a populated schema-v1 database meeting migration 0002) upgrades by
 *   applying ONLY the pending migrations instead of being silently skipped
 *   (which could hide migration defects).
 * - Re-running the helper at the latest version is a no-op.
 * - Plans are validated BEFORE any database access; an invalid plan can
 *   never alter the database (see `validateMigrationPlan`).
 * - Each migration is applied as ONE atomic `db.batch()` (D1 batches are
 *   implicit transactions): a failed migration rolls back completely and
 *   leaves the database at its previous version.
 *
 * Mechanism note: D1's `exec()` cannot reliably execute multi-line
 * statements, so each migration file is split into individual statements and
 * applied as one atomic `db.batch()` — mirroring how
 * `wrangler d1 migrations apply` runs a migration file as a single unit. The
 * blueprint-derived SQL contains no semicolons inside string literals and no
 * triggers, so a strict split on `;` is safe here (the schema tests pin the
 * resulting table/index sets, so any mis-split fails loudly).
 */

export interface MigrationDescriptor {
  /** Migration identifier, matching the file name convention `NNNN_name`. */
  readonly id: string;
  /** Target application schema version AFTER this migration is applied. */
  readonly version: number;
  /** Raw migration SQL, imported at build time via Vite `?raw`. */
  readonly sql: string;
}

/**
 * Ordered migration list — APPEND-ONLY and strictly ascending by version
 * (AGENTS.md §6: applied migrations are never edited or reordered; newer
 * schema changes append `0006_*.sql` and newer).
 *
 * R1.22 LINEAR PATH: the list is ONE strictly ascending chain —
 *   0001 (v1) -> 0002 (v2) -> 0003 (v3, the APPLIED accepted history)
 *   -> 0004_source_poll_ownership (v4, the R09 ownership candidate)
 *   -> 0005_admin_post_pipeline (v5, the admin post candidate ON TOP of the
 *      ownership migration)
 *   -> 0006_admin_post_editorial_source (v6, the R1.22 editorial→post
 *      provenance: nullable source_update_id + the per-version editorial
 *      link + the partial unique conversion index, ON TOP of the admin post
 *      pipeline)
 *   -> 0007_inbound_pipeline (v7, the slice-4 inbound AI-admin pipeline:
 *      published_posts (the source-message edit anchor + channel message
 *      ids) + inbound_approvals (the 24-hour approval preview with its
 *      guarded state machine), ON TOP of the editorial provenance)
 *   -> 0008_live_watchlists (v8, the slice-5 live watchlists:
 *      watchlist_entries + chart_snapshots / chart_snapshot_rows +
 *      watchlist_signals + watchlist_aliases + watchlist_exclusions,
 *      ON TOP of the inbound pipeline)
 *   -> 0009_post_management_near_dup (v9, the slice-6 post management +
 *      near-dup detection: channel_pins + story_merges +
 *      quality_rejections + channel_post_deletes, ON TOP of the live
 *      watchlists)
 *   -> 0010_soul_versioning (v10, the slice-8 Soul versioning: `souls` +
 *      `published_posts.soul_version`, ON TOP of the post-management +
 *      near-dup tables)
 *   -> 0011_autonomous_soul_stamp (v11, the slice-9 autonomous Soul
 *      stamp: `publications.soul_version`, ON TOP of the Soul
 *      versioning)
 *   -> 0012_ai_image_provenance (v12, the ADR-0072 AI image generation:
 *      `media_assets.ai_provider` / `ai_model` / `ai_prompt` /
 *      `ai_seed`, ON TOP of the autonomous Soul stamp)
 *   -> 0013_bridge_gate_progress (v13, the ADR-0074 bridge livelock fix:
 *      `draft_gate_evaluations` — per-draft gate-evaluation progress so
 *      deterministically-failing oldest drafts can never head-block the
 *      bridge scan again, ON TOP of the AI image provenance)
 *   -> 0014_dlq_resurrection (v14, the ADR-0088 DLQ resurrection counters:
 *      jobs.resurrect_count + resurrected_at_ms)
 *   -> 0015_gate_outcome_eligible_short (v15, the ADR-0092 §2 short-news
 *      CHECK widening: `draft_gate_evaluations.last_outcome` admits
 *      `eligible_short` alongside `eligible_auto` / `requires_review` /
 *      `refused`, via the 0006 table-recreation precedent)
 *   -> 0016_gate_outcome_deferred (v16, the ADR-0097 §5 OD-024 CHECK
 *      widening: `draft_gate_evaluations.last_outcome` admits `deferred`
 *      alongside the v15 set, via the same table-recreation precedent)
 * The order here is exactly the order real Wrangler applies the files
 * (lexical filename order, one atomic batch per file), so a database that
 * walked the whole chain reports schema 17 with ALL capabilities present.
 * All candidates remain LOCAL-ONLY until the owner separately authorizes
 * remote application.
 *
 * TEST-ONLY synthetic descriptors (see
 * `tests/fixtures/migration-0002-synthetic.sql`) are injected via the `plan`
 * parameter of `applyMigrations` — they are NEVER added to this list.
 */
export const MIGRATIONS: readonly MigrationDescriptor[] = [
  { id: '0001_initial_schema', version: 1, sql: migration0001 },
  { id: '0002_telegram_update_lifecycle', version: 2, sql: migration0002 },
  { id: '0003_job_dlq_delivery', version: 3, sql: migration0003 },
  { id: '0004_source_poll_ownership', version: 4, sql: migration0004Candidate },
  { id: '0005_admin_post_pipeline', version: 5, sql: migration0005 },
  { id: '0006_admin_post_editorial_source', version: 6, sql: migration0006 },
  { id: '0007_inbound_pipeline', version: 7, sql: migration0007 },
  { id: '0008_live_watchlists', version: 8, sql: migration0008 },
  { id: '0009_post_management_near_dup', version: 9, sql: migration0009 },
  { id: '0010_soul_versioning', version: 10, sql: migration0010 },
  { id: '0011_autonomous_soul_stamp', version: 11, sql: migration0011 },
  { id: '0012_ai_image_provenance', version: 12, sql: migration0012 },
  { id: '0013_bridge_gate_progress', version: 13, sql: migration0013 },
  { id: '0014_dlq_resurrection', version: 14, sql: migration0014 },
  { id: '0015_gate_outcome_eligible_short', version: 15, sql: migration0015 },
  { id: '0016_gate_outcome_deferred', version: 16, sql: migration0016 },
  { id: '0017_resource_indexes', version: 17, sql: migration0017 },
];

/**
 * The APPLIED accepted history (migrations 0001–0003, schema version 3) —
 * the append-only base the linear candidates stand on.
 */
const APPLIED_MIGRATION_BASE: readonly MigrationDescriptor[] = MIGRATIONS.filter(
  (migration) => migration.version <= 3,
);

/**
 * TEST-ONLY plan for the pipeline-mechanics suites written in the LEGACY
 * era (Round 1.7/1.8 ingestion behaviors, pre-R09): applies exactly the
 * accepted 0001–0003 history so the database reports the honest legacy
 * capability state (schema 3). Ownership-mode behavior has its own
 * dedicated suites (ROUND19 plan at schema 4); the R1.20-R1 linear chain
 * default covers the final candidate state.
 */
export const LEGACY_APPLIED_MIGRATION_PLAN: readonly MigrationDescriptor[] = [
  ...APPLIED_MIGRATION_BASE,
];

/** Synthetic version-2 descriptor — TEST INFRASTRUCTURE ONLY. */
export const SYNTHETIC_MIGRATION_0002: MigrationDescriptor = {
  id: 'test_0002_synthetic',
  version: 2,
  sql: migration0002Synthetic,
};

/**
 * Round 1.9 — the R09 ownership migration descriptor (schema 3 → 4).
 *
 * LOCAL CANDIDATE ONLY: a real database receives it exclusively through
 * `wrangler d1 migrations apply` with explicit owner approval (NONE has been
 * requested or executed). In tests it reaches disposable workerd D1
 * databases through the LINEAR default plan (as migration 4 of 5) or the
 * explicit `ROUND19_MIGRATION_PLAN` below (stopping at version 4) for
 * suites that exercise the ownership-only intermediate state. The DDL is
 * byte-identical to the independently reviewed Round 1.5 design fixture
 * (`tests/fixtures/proposed-0004-source-poll-ownership.sql`); only the
 * header comment differs.
 */
export const ROUND19_CANDIDATE_MIGRATION_0004: MigrationDescriptor = {
  id: '0004_source_poll_ownership',
  version: 4,
  sql: migration0004Candidate,
};

/**
 * Round 1.9 TEST-ONLY plan: the accepted append-only set 0001–0003 plus
 * the 0004 candidate — the honest schema-4 intermediate state of the linear
 * path (ownership present, admin post ABSENT). Plan validation (strict
 * continuity 1..4) applies unchanged. Tests that exercise the ownership
 * intermediate state pass this plan explicitly to `applyMigrations` —
 * disposable test databases ONLY.
 */
export const ROUND19_MIGRATION_PLAN: readonly MigrationDescriptor[] = [
  ...APPLIED_MIGRATION_BASE,
  ROUND19_CANDIDATE_MIGRATION_0004,
];

/** Stable reason codes for invalid migration plans. */
export type MigrationPlanIssueCode =
  'empty_plan' | 'invalid_version' | 'duplicate_version' | 'non_ascending_versions' | 'version_gap';

/**
 * Thrown BEFORE any database access when a migration plan is structurally
 * invalid. Carries a stable machine-readable `code`; messages contain only
 * indexes, identifiers, and version numbers — never SQL content.
 */
export class MigrationPlanError extends Error {
  readonly code: MigrationPlanIssueCode;

  constructor(code: MigrationPlanIssueCode, message: string) {
    super(message);
    this.name = 'MigrationPlanError';
    this.code = code;
  }
}

/**
 * Validate a migration plan WITHOUT touching the database.
 *
 * Rules:
 * - the plan must not be empty;
 * - every descriptor must target a positive integer version
 *   (`invalid_version`);
 * - versions must be unique (`duplicate_version`);
 * - versions must be strictly ascending in list order
 *   (`non_ascending_versions`);
 * - strict continuity is expected: versions must be exactly `1..N`
 *   (`version_gap`) — an append-only migration history cannot have holes.
 */
export function validateMigrationPlan(plan: readonly MigrationDescriptor[]): void {
  if (plan.length === 0) {
    throw new MigrationPlanError(
      'empty_plan',
      'migration plan must contain at least one migration',
    );
  }
  for (const [index, migration] of plan.entries()) {
    if (!Number.isSafeInteger(migration.version) || migration.version <= 0) {
      throw new MigrationPlanError(
        'invalid_version',
        `migration at index ${index} (${migration.id}) must target a positive integer schema version`,
      );
    }
  }
  for (const [index, migration] of plan.entries()) {
    const previous = index > 0 ? plan[index - 1] : undefined;
    if (previous !== undefined && previous.version === migration.version) {
      throw new MigrationPlanError(
        'duplicate_version',
        `migration plan contains duplicate target version ${migration.version}`,
      );
    }
  }
  for (const [index, migration] of plan.entries()) {
    const previous = index > 0 ? plan[index - 1] : undefined;
    if (previous !== undefined && previous.version > migration.version) {
      throw new MigrationPlanError(
        'non_ascending_versions',
        `migration plan is not strictly ascending at index ${index} (${migration.id})`,
      );
    }
  }
  for (const [index, migration] of plan.entries()) {
    if (migration.version !== index + 1) {
      throw new MigrationPlanError(
        'version_gap',
        `strict continuity expected: migration at index ${index} must target version ${index + 1} (got ${migration.version})`,
      );
    }
  }
}

export interface MigrationApplyResult {
  /** Application schema version observed BEFORE applying (0 = fresh DB). */
  readonly observedVersion: number;
  /** Migrations actually applied, in application order (empty = no-op). */
  readonly applied: readonly MigrationDescriptor[];
  /** Application schema version after the call returns. */
  readonly finalVersion: number;
}

/**
 * Read the currently applied APPLICATION schema version safely.
 *
 * - `schema_metadata` table or row missing (fresh database) -> 0.
 * - Corrupt/unparsable version value -> MigrationPlanError (fail loud; never
 *   guess a version and never re-apply migrations over unknown state).
 * - Unexpected driver failures propagate (fail loud).
 */
async function readAppliedSchemaVersion(db: D1Database): Promise<number> {
  let row: { value: string } | null;
  try {
    row = await db
      .prepare(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
      .first<{ value: string }>();
  } catch (error) {
    if (error instanceof Error && /no such table/i.test(error.message)) {
      return 0;
    }
    throw error;
  }
  if (row === null) {
    return 0;
  }
  const parsed = Number.parseInt(row.value, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new MigrationPlanError(
      'invalid_version',
      'applied schema_metadata.schema_version is corrupt (expected a positive integer)',
    );
  }
  return parsed;
}

/** Strip `--` comment lines and split into non-empty statements. */
export function splitSqlStatements(sql: string): string[] {
  const withoutLineComments = sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
  return withoutLineComments
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/**
 * Apply PENDING migrations (target version > observed version) in strict
 * ascending order to the given D1 database.
 *
 * - Defaults to the real append-only `MIGRATIONS` list; tests may inject a
 *   synthetic plan (e.g. including the version-2 synthetic descriptor).
 * - The plan is validated FIRST — an invalid plan throws before the database
 *   is touched at all.
 * - At the latest version this is a no-op (empty `applied` list).
 * - Each migration runs as ONE atomic batch; a failed migration rolls back
 *   completely and the error propagates, leaving the database at the previous
 *   version.
 */
export async function applyMigrations(
  db: D1Database,
  plan: readonly MigrationDescriptor[] = MIGRATIONS,
): Promise<MigrationApplyResult> {
  validateMigrationPlan(plan);

  const observedVersion = await readAppliedSchemaVersion(db);
  const pending = plan.filter((migration) => migration.version > observedVersion);

  for (const migration of pending) {
    const statements = splitSqlStatements(migration.sql).map((statement) => db.prepare(statement));
    // One atomic transaction per migration — D1 batches roll back completely
    // on failure, so the database stays at its previous version.
    await db.batch(statements);
  }

  return {
    observedVersion,
    applied: pending,
    finalVersion: pending.length > 0 ? pending[pending.length - 1]!.version : observedVersion,
  };
}
