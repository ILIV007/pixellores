import type { LogLevel } from './log-level';
import type { QueueEnvelope } from './queue';

/**
 * Typed environment contracts for the Pixel Worker.
 *
 * Three tiers exist on purpose:
 *
 * 1. `WorkerEnv` — what the entrypoints actually consume in Phase 0.
 *    Matches exactly what wrangler.jsonc provides today (vars only).
 *
 * 2. `PixelBindings` / `PixelConfig` / `PixelSecrets` — the full future
 *    binding and configuration contract, fixed by the blueprint
 *    (docs/blueprint/v1/PIXEL_IMPLEMENTATION_SPEC_v1.md §4). Binding names are
 *    authoritative: DB, CACHE, JOBS, MEDIA, AI.
 *
 * 3. `PixelEnv` — the composition of all tiers, representing the production
 *    environment once every phase has landed.
 *
 * Rule: code must never access a binding that is not declared in wrangler.jsonc
 * for the current phase (see ADR-0005 and docs/ROADMAP.md).
 */

/** Future Cloudflare resource bindings. NOT bound in Phase 0. */
export interface PixelBindings {
  /** D1 database — the source of truth for all durable state. */
  readonly DB: D1Database;
  /** KV namespace — cache/lock optimization only, never authoritative. */
  readonly CACHE: KVNamespace;
  /** Queues producer for the `pixel-jobs` queue (consumer configured separately). */
  readonly JOBS: Queue<QueueEnvelope>;
  /** R2 bucket — temporary, rights-cleared media artifacts only. */
  readonly MEDIA: R2Bucket;
  /** Workers AI binding. */
  readonly AI: Ai;
}

/**
 * Non-secret configuration values. Safe to expose in logs/health output
 * (never echoed wholesale — see docs/SECURITY_MODEL.md logging rules).
 */
export interface PixelConfig {
  /** Deployment environment discriminator. */
  readonly ENVIRONMENT: 'development' | 'preview' | 'production';
  /** Minimum log level emitted by the structured logger. */
  readonly LOG_LEVEL: LogLevel;
  /** Build/version marker reported by /health. */
  readonly APP_VERSION: string;
  /**
   * Commit identifier reported by GET /version (Phase 1A, ADR-0020).
   * Non-secret build metadata; the local placeholder is invalid in production.
   */
  readonly APP_COMMIT: string;
  /**
   * Expected D1 schema version, validated as a strict positive decimal
   * integer string (Phase 1A, ADR-0019/0020).
   */
  readonly SCHEMA_VERSION: string;
  /**
   * Target channel username (e.g. "@pixellores").
   * Classified as non-secret config because the channel username is publicly
   * observable; decided in ADR-0009 (closed OD-001) — stays OUTSIDE
   * PixelSecrets and the future secret catalog.
   */
  readonly TARGET_CHANNEL: string;
}

/**
 * Secret values. Names are contract; values exist only in Cloudflare secrets
 * (`wrangler secret put`) or a git-ignored `.dev.vars` file for local dev.
 * Never log, echo, commit, or embed these values anywhere.
 */
export interface PixelSecrets {
  readonly BOT_TOKEN: string;
  readonly WEBHOOK_SECRET: string;
  readonly OWNER_TELEGRAM_ID: string;
  /**
   * CONDITIONAL (owner round 1.10.6 amendment): the Workers-AI-only path
   * does NOT require a Gemini key. Optional — used only when the Gemini
   * fallback is separately gated on (AI_GEMINI_ENABLED) AND its Free-tier
   * eligibility is at least PARTIAL (ADR-0067, docs verified 2026-11-21).
   */
  readonly GEMINI_API_KEY?: string;
  /**
   * NOT part of the current active policy (owner round 1.10.6 amendment):
   * Groq is not a supported provider in the versioned AI policy and no
   * path requires this key. Kept as an optional future-secret name only.
   */
  readonly GROQ_API_KEY?: string;
  readonly YOUTUBE_API_KEY: string;
  /**
   * SECRET (Phase 66, ADR-0096) — the Exa API key for full-article
   * enrichment (/contents) + targeted fact-check search (/search).
   * Conditional: consumed only when the EDITORIAL_EXA_ENRICHMENT_ENABLED
   * gate is on. Values exist only via `wrangler secret put` or a
   * git-ignored `.dev.vars` file; never logged, echoed, or serialized.
   */
  readonly EXA_API_KEY?: string;
  readonly REDDIT_CLIENT_ID: string;
  readonly REDDIT_CLIENT_SECRET: string;
  readonly IGDB_CLIENT_ID: string;
  readonly IGDB_CLIENT_SECRET: string;
  /** Optional — only if authenticated GitHub access becomes necessary. */
  readonly GITHUB_TOKEN?: string;
  /** Optional — only if authenticated Bluesky access becomes necessary. */
  readonly BLUESKY_APP_PASSWORD?: string;
  /**
   * CONDITIONAL (ai-policy-v2.3 / ADR-0069): the Workers-AI REST API
   * token for the BACKUP Cloudflare account (Workers AI Write
   * permission, created in the backup account's dashboard). Required
   * only when the failover kill switch (AI_FAILOVER_ENABLED) is on.
   * Values exist only via `wrangler secret put` on the PRIMARY worker or
   * a git-ignored `.dev.vars` file; never logged, echoed, committed, or
   * embedded anywhere. The backup token's blast radius is Workers AI
   * inference on the backup account only.
   */
  readonly BACKUP_WORKERS_AI_API_TOKEN?: string;
}

/** Full production environment once all phases have landed. */
export type PixelEnv = PixelBindings & PixelConfig & PixelSecrets;

/**
 * Phase 0/1A worker environment: the vars declared in wrangler.jsonc plus the
 * Phase 1A local D1 placeholder binding (ADR-0019; no Cloudflare resource
 * exists). All fields optional-with-validated-defaults so a bare runtime (and
 * tests without any configuration) still boot safely.
 */
export interface WorkerEnv {
  readonly APP_VERSION?: string;
  readonly ENVIRONMENT?: string;
  readonly LOG_LEVEL?: string;
  /**
   * Commit identifier (Phase 1A build metadata, ADR-0020). Optional with a
   * validated local default; invalid values fail readiness closed.
   */
  readonly APP_COMMIT?: string;
  /**
   * Expected D1 schema version as a strict positive decimal integer string
   * (Phase 1A, ADR-0019). Optional with a validated local default; invalid
   * values fail readiness closed — never silently coerced.
   */
  readonly SCHEMA_VERSION?: string;
  /**
   * D1 binding, declared in wrangler.jsonc starting Phase 1A as a LOCAL
   * placeholder (no resource created — ADR-0019). Optional: runtimes and
   * tests without D1 keep working in offline mode; when the binding IS
   * present, readiness additionally verifies schema health (ADR-0021).
   */
  readonly DB?: D1Database;
  // ---------------------------------------------------------------------------
  // Phase 3 configuration (durable job/queue engine — ADR-0036).
  // The engine is FAIL-CLOSED: with the flag off, cron and queue behavior
  // is identical to the Phase 2 Telegram-only deployment. Queue bindings
  // are declared in the PREVIEW environment only (producer JOBS →
  // pixel-jobs-preview, DLQ producer → pixel-dlq-preview); nothing is
  // provisioned by this repository pass (operator runbook only).
  // ---------------------------------------------------------------------------
  /**
   * NON-SECRET jobs engine feature flag ('true' | 'false'; default 'false').
   * Cron dispatch and queue consumption exist only while this is 'true'
   * AND the required bindings are present (missing bindings fail closed —
   * never a partial or ack-all path).
   */
  readonly JOBS_ENABLED?: string;
  /**
   * NON-SECRET source-ingestion feature flag ('true' | 'false'; default
   * 'false'). Gates due-source scheduling and the `sources.fetch_poll`
   * handler ONLY — never the jobs engine (Phase 4, ADR-0038 §1). Ships
   * 'false' in the delivered tree (local AND preview); per-source
   * enablement remains a separate owner control.
   */
  readonly SOURCE_INGESTION_ENABLED?: string;
  /**
   * NON-SECRET editorial feature flag ('true' | 'false'; default 'false').
   * Gates the `editorial.prepare_draft` job type ONLY (Phase 5A,
   * ADR-0042 §3). While OFF the type is losslessly policy-paused
   * (ADR-0040 semantics): no attempt burn, no poison, no writes. It never
   * implies AI activation — `AI_ENABLED` stays an independent gate.
   */
  readonly EDITORIAL_ENABLED?: string;
  /**
   * Queues producer binding for the jobs queue (blueprint §4 binding name).
   * Optional: only present where wrangler.jsonc declares it (preview).
   * Carries bounded job REFERENCES only — never payloads.
   */
  readonly JOBS?: Queue<unknown>;
  /**
   * Queues producer binding for the DLQ queue (blueprint §4 "DLQ:
   * pixel-dlq"). Optional; carries bounded safe dead-letter references.
   */
  readonly DLQ?: Queue<unknown>;
  // ---------------------------------------------------------------------------
  // Phase 2 configuration (Telegram secure ingress + admin foundation).
  // Names are contract; secret VALUES exist only via `wrangler secret put`
  // or a git-ignored `.dev.vars` file. They are validated by
  // src/shared/config/phase2.ts and never logged, echoed, or serialized.
  // ---------------------------------------------------------------------------
  /**
   * NON-SECRET ingress feature flag ('true' | 'false'; default 'false').
   * The webhook route fails closed to a uniform 404 unless this is 'true'
   * AND the full Phase 2 configuration is valid.
   */
  readonly TELEGRAM_INGRESS_ENABLED?: string;
  /** NON-SECRET target public channel username (e.g. "@pixellores") — ADR-0009. */
  readonly TARGET_CHANNEL?: string;
  /** SECRET — Telegram bot token. Never logged or echoed. */
  readonly BOT_TOKEN?: string;
  /** SECRET — webhook shared secret (min strength 32, [A-Za-z0-9_-]). Never logged. */
  readonly WEBHOOK_SECRET?: string;
  /** SECRET — owner Telegram numeric user ID (bootstrap identity). Never logged. */
  readonly OWNER_TELEGRAM_ID?: string;
  // ---------------------------------------------------------------------------
  // Phase 6 configuration (AI adapters — ADR-0041). FAIL-CLOSED: with the
  // flags off (the shipped default everywhere) the AI draft service is the
  // typed deferred `ai_disabled` outcome with ZERO provider calls, ZERO
  // budget writes, and ZERO binding access. Native binding details stay at
  // the adapter boundary; the domain never imports SDK types.
  // ---------------------------------------------------------------------------
  /**
   * NON-SECRET AI feature flag ('true' | 'false'; default 'false'). Gates
   * the whole AI draft service (ADR-0041). Validated by
   * src/shared/config/phase6.ts.
   */
  readonly AI_ENABLED?: string;
  /**
   * NON-SECRET AI image-generation feature flag ('true' | 'false';
   * default 'false'; ADR-0072). INDEPENDENT fail-closed gate for the
   * Workers AI image service (flux-1-schnell) — it NEVER implies
   * AI_ENABLED and AI_ENABLED never implies it; with the flag OFF the
   * image service is the typed deferred `ai_disabled` with ZERO
   * provider calls, ZERO budget writes, and ZERO binding access, and
   * no-photo posts go out as text exactly as before. Validated by
   * src/shared/config/phase6.ts.
   */
  readonly AI_IMAGE_ENABLED?: string;
  /**
   * NON-SECRET Gemini fallback operator gate ('true' | 'false'; default
   * 'false'). Eligibility is PARTIAL since ADR-0067 (the free tier is
   * verified in official docs 2026-11-21; the per-project quota is
   * unpublished) — the flag is the operator opt-in, bounded by the
   * 40/day app cap; the versioned policy records the partial state.
   */
  readonly AI_GEMINI_ENABLED?: string;
  /**
   * NON-SECRET Gemini API origin (optional; default the official
   * `https://generativelanguage.googleapis.com`). Operator-controlled
   * relay origin (ADR-0067): strict https-only, no credentials/query/
   * fragment, validated fail-closed by src/shared/config/phase6.ts.
   * Never a secret — the origin is not sensitive, only the key is.
   */
  readonly GEMINI_API_BASE_URL?: string;
  /**
   * NON-SECRET event-relation task gate ('true' | 'false'; default
   * 'false'; R1.17/Phase 5E-1). INDEPENDENT fail-closed flag for the
   * bounded event-relation adjudication step — it NEVER implies
   * AI_ENABLED or EDITORIAL_ENABLED; with the flag OFF the relation step
   * performs zero retrieval, zero adjudication, and zero writes.
   */
  readonly EVENT_RELATION_ENABLED?: string;
  /**
   * NON-SECRET read-only admin review gate ('true' | 'false'; default
   * 'false'; R1.18/Phase 9A slice — ADR-0046). INDEPENDENT fail-closed
   * flag for the `/drafts` read-only Telegram surface and its help
   * advertisement — it NEVER implies AI, editorial generation, ingestion,
   * the relation step, the Telegram ingress itself, or any write path.
   */
  readonly ADMIN_REVIEW_ENABLED?: string;
  readonly ADMIN_QUEUE_ENABLED?: string;
  /**
   * NON-SECRET write-capable queue disposition surface gate ('true' |
   * 'false'; default 'false'; Phase 9C). INDEPENDENT fail-closed flag for
   * the /queue <publicationId> detail view, its cancel button and its
   * single-use disposition callback. The ONE disposition is the pol1
   * cancel from pending/retry_wait/failed — a STOP, never a resend. Never
   * implies the read screen, the scheduler send path, or any other write.
   */
  readonly ADMIN_QUEUE_WRITE_ENABLED?: string;
  /**
   * NON-SECRET owner-only admin management surface gate ('true' |
   * 'false'; default 'false'; issue #8). INDEPENDENT fail-closed flag
   * for the /admins list/add/remove/role commands and their single-use
   * confirm/cancel callbacks. The ONLY mutations are admin rows in D1
   * plus their audit events. Never implies any send, publish, or
   * scheduler path.
   */
  readonly ADMIN_MANAGE_ENABLED?: string;
  /**
   * NON-SECRET album media-group capture surface gate ('true' | 'false';
   * default 'false'; Phase 9D). INDEPENDENT fail-closed flag for the
   * /album_capture session surface. Evidence gathering with rights-unknown
   * candidates (OD-010); never a send path.
   */
  readonly ADMIN_ALBUM_CAPTURE_ENABLED?: string;
  /**
   * NON-SECRET admin post pipeline gate ('true' | 'false'; default 'false';
   * R1.20-R). INDEPENDENT fail-closed flag for the authorized admin post
   * capture/preview/approve/callback surface. Never implies the ingress,
   * AI, editorial, ingestion, or ANY send path.
   */
  readonly ADMIN_POST_ENABLED?: string;
  /**
   * NON-SECRET admin post LIVE publication gate ('true' | 'false'; default
   * 'false'; R1.20-R). While OFF an approved post can NEVER reach the real
   * channel — the publish action stops before any publication row or Bot
   * API call. Independent of ADMIN_POST_ENABLED.
   */
  readonly ADMIN_POST_LIVE_PUBLISH_ENABLED?: string;
  /**
   * Workers AI binding (blueprint §4 binding name AI). Optional: only
   * present where wrangler.jsonc declares it (preview — configuration-as-
   * code reconciliation of the owner-approved dashboard binding). With
   * AI_ENABLED off this binding is never accessed.
   */
  readonly AI?: Ai;
  /**
   * KV cache namespace (blueprint §4 binding name CACHE). Optional: only
   * present where wrangler.jsonc declares it (preview — namespace
   * `pixel-cache-preview`, provisioned 2026-11-21). Cache ONLY, never
   * authoritative state; resolved through `resolveKvCache`, which fails
   * typed (`kv_binding_absent`) when the binding is missing. With the
   * binding absent every caller falls back to D1.
   */
  readonly CACHE?: KVNamespace;
  /**
   * R2 bucket for temporary rights-cleared media (blueprint §4 binding
   * name MEDIA). Optional: only present where wrangler.jsonc declares it.
   * NOT provisioned — R2 is not enabled on the Pixel account (API 403
   * code 10042, 2026-11-21); enablement is the single owner dashboard
   * action (Workers & Pages → R2 → enable). Resolved through
   * `resolveR2MediaStorage`, which fails typed (`r2_binding_absent`)
   * when the binding is missing; the media path refuses fail-closed.
   */
  readonly MEDIA?: R2Bucket;
  /**
   * SECRET (Phase 66, ADR-0096) — the Exa API key (conditional; the
   * enrichment step does NOT run without it). Values exist only via
   * `wrangler secret put` or a git-ignored `.dev.vars` file; never
   * logged, echoed, or serialized.
   */
  readonly EXA_API_KEY?: string;
  /**
   * SECRET — Gemini API key (conditional; the Workers-AI-only path does
   * NOT require it). Values exist only via `wrangler secret put` or a
   * git-ignored `.dev.vars` file; never logged, echoed, or serialized.
   */
  readonly GEMINI_API_KEY?: string;
  /**
   * NON-SECRET (ai-policy-v2.3 / ADR-0069) — the BACKUP Cloudflare
   * account id for the Workers AI REST failover path. Operator var
   * (never a code constant); strictly format-validated by parseAiConfig
   * when present. The backup API token is the SECRET sibling
   * (BACKUP_WORKERS_AI_API_TOKEN) and never appears in vars.
   */
  readonly BACKUP_CF_ACCOUNT_ID?: string;
  /**
   * SECRET (ai-policy-v2.3 / ADR-0069) — the Workers AI REST API token
   * for the BACKUP Cloudflare account, stored on the PRIMARY worker.
   * Conditional: consumed only when the failover kill switch is on.
   * Values exist only via `wrangler secret put` or a git-ignored
   * `.dev.vars` file; never logged, echoed, or serialized.
   */
  readonly BACKUP_WORKERS_AI_API_TOKEN?: string;
}
