import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyMigrations } from '../helpers/migrations';
import { fullArticleBody } from '../helpers/full-article';
import { createDbExecutor, type DbExecutor } from '../../src/adapters/db/db-executor';
import { fixedClock, type MutableClock } from '../../src/shared/time/clock';
import { createLogger, type LogSink } from '../../src/observability/logger';
import { createAiRewriteService } from '../../src/application/ai/rewrite-service';
import { createEditorialRewriteDraftHandler } from '../../src/application/editorial/rewrite-draft-handler';
import { bridgeReadyDrafts } from '../../src/application/publishing/auto-publish-bridge';
import { findDraftById } from '../../src/adapters/db/editorial-store';
import type { AiCallOutcome, AiProviderPort } from '../../src/domain/ai/types';
import { buildDraftDocument, EDITORIAL_DRAFT_LAYOUT } from '../../src/domain/editorial/mapper';
import { buildEvidenceGuardReport } from '../../src/domain/editorial/evidence-guard';
import { buildFactGuardReport } from '../../src/domain/editorial/fact-guard';
import { buildCandidateDiscoveryReport } from '../../src/domain/editorial/candidate-discovery';
import { buildCandidateAssessmentReport } from '../../src/domain/editorial/candidate-assessment';
import { emptyEntityMentionsReport } from '../../src/domain/editorial/entity-mentions';
import { disabledEventRelationReport } from '../../src/domain/editorial/event-relation-decision';
import { tehranBudgetDay, msUntilNextBudgetResume } from '../../src/shared/time/tehran-day';
import { sweepHumanApprovedDrafts } from '../../src/application/publishing/human-approval-sweep';
import {
  editorialRewriteDraftIdempotencyKey,
  rewriteJobIdForDraft,
} from '../../src/domain/editorial/identity';
import {
  AI_CIRCUIT_BREAKER_COOLDOWN_MS,
  recordAiCircuitBreakerFailure,
} from '../../src/application/ai/ai-circuit-breaker';

/**
 * ADR-0070 — the rewrite stage over REAL workerd D1, with the ONLY
 * artificial piece being the Gemini PORT (zero network, zero live
 * inference):
 *
 *   REAL draft row -> REAL rewrite handler (fenced atomic commit:
 *   rewritten document + news_rewrite ai_runs row, rowcount is the
 *   authority) -> REAL bridge seam (rewriteRequired defers raw drafts,
 *   never bridges failed ones).
 *
 * The honesty boundary pinned here:
 *  - a fenced document update is atomic: a terminal draft refuses
 *    with ZERO writes, and a second execution of the same job writes
 *    nothing twice (no second rewrite, no second ai_runs row);
 *  - quota_denied defers to the next Tehran midnight WITHOUT
 *    consuming a rewrite attempt (no document write);
 *  - a safety refusal marks the draft rewrite.failed and the bridge
 *    never auto-publishes it.
 */

const NOW = 1_700_000_000_000;
const STORY_ID = 'edst_rewrite_test';
const DRAFT_ID = 'edd_rewrite_test';
const JOB_ID = 'edrw_test_job';
const DESTINATION = '@pixel_channel_rewrite_test';

const logger = createLogger({ level: 'error', sink: (() => {}) as unknown as LogSink });

const ITEM_ID = 'item-0001';
const HASH = 'a'.repeat(64);

const GUARD_REPORT = buildEvidenceGuardReport({
  snapshot: { sourceItemId: ITEM_ID, contentHash: HASH },
  evidence: { evidenceId: ITEM_ID, excerptText: 'متن شاهد آزمایشی', excerptTruncated: false },
  draftClaims: [{ text: 'ادعای مدل', evidenceIds: [ITEM_ID] }],
  draftHeadlineFa: 'تیتر خام',
  draftSummaryFa: 'خلاصهٔ خام',
  draftSourceItemId: ITEM_ID,
});
const NO_CANDIDATES_REPORT = buildCandidateDiscoveryReport({
  snapshot: { sourceItemId: ITEM_ID, contentHash: HASH },
  storyId: STORY_ID,
  lookups: [],
  matches: [],
});
const NO_CANDIDATES_ASSESSMENT = buildCandidateAssessmentReport({
  discovery: NO_CANDIDATES_REPORT,
});
const NO_MENTIONS_REPORT = emptyEntityMentionsReport({ sourceItemId: ITEM_ID, contentHash: HASH });
const DISABLED_EVENT_RELATION_REPORT = disabledEventRelationReport({
  sourceItemId: ITEM_ID,
  contentHash: HASH,
});

/**
 * ADR-0086 §2/§3 — the ag2-eligible summary (5 sentences, 110 words)
 * for the eligible raw draft: the gate needs ≥2 sentences and ≥100
 * words. Phase 65 order 5: the rewritten text carries its OWN summary
 * (`REVOICED_SUMMARY`, below) — a near-verbatim echo of the raw
 * summary is refused by the dryness guard (`rewrite_still_dry`), so
 * the canned rewrite must genuinely revoice to pass the seam.
 */
const LONG_SUMMARY =
  'خبر تازه از دنیای بازی‌ها می‌آید و چند نکتهٔ مهم دارد که برای بازیکنان اهمیت دارد. ' +
  'نخست اینکه استودیو بازی تازه را معرفی کرده و جزئیات تازه‌ای از گیم‌پلی را نشان داده است که پیش‌تر دیده نشده بود. ' +
  'دوم اینکه بازی دوم هم معرفی شد و سازندگان می‌گویند تجربهٔ بازی روان‌تر و کامل‌تر شده است. ' +
  'سوم اینکه بازی سوم نیز معرفی شد و منتقدان نخستین برداشت‌های خود را منتشر کرده‌اند و بیشتر آن‌ها از طراحی جهان بازی تعریف کرده‌اند. ' +
  'در پایان باید گفت که این خبر نشان می‌دهد استودیو به بازخورد بازیکنان گوش داده و نسخهٔ تازه را با دقت بیشتری ساخته است و بازیکنان می‌توانند منتظر تجربه‌ای بهتر باشند.';

/**
 * Phase 65 order 5 — the Soul revoicing of LONG_SUMMARY (same facts,
 * different words, conversational voice; 5 sentences, ~110 words, so
 * it stays ag2-eligible). Its content-stem overlap with LONG_SUMMARY
 * is well under the dryness guard's 0.8 bar, and it shares almost
 * nothing with the verdict — so the rewrite passes the numbers →
 * repetition → dryness chain instead of being refused as an echo.
 */
const REVOICED_SUMMARY =
  'بذار این خبر تازه از دنیای بازی‌ها رو به زبون خودمونی برات بگم؛ چند تا نکتهٔ مهم توش هست که برای بازیکن‌ها حسابی اهمیت داره. ' +
  'اول اینکه استودیو از یه بازی تازه رونمایی کرده و صحنه‌هایی از گیم‌پلی رو به نمایش گذاشته که قبلاً هیچ‌جا دیده نشده بود. ' +
  'بعدش هم بازی دوم معرفی شد و سازنده‌ها می‌گن تجربهٔ بازی خیلی روان‌تر و کامل‌تر از قبل شده. ' +
  'بازی سوم هم اومده و نقدنویس‌ها اولین برداشت‌هاشون رو نوشتن و بیشترشون از طراحی دنیای بازی تعریف کردن. ' +
  'خلاصه اینکه این خبر نشون می‌ده استودیو به نظرات بازیکن‌ها توجه کرده و نسخهٔ تازه رو با دقت بیشتری ساخته و بازیکن‌ها می‌تونن منتظر یه تجربهٔ بهتر باشن.';

/** Three distinct number-less claims: the gate's grounding is a number
 * lens, so number-less claims never require review — the same
 * relationship to the excerpt as the old single «ادعای مدل» claim. */
const ELIGIBLE_CLAIMS = [
  { text: 'ادعای مدل یک', evidenceIds: [ITEM_ID] },
  { text: 'ادعای مدل دو', evidenceIds: [ITEM_ID] },
  { text: 'ادعای مدل سه', evidenceIds: [ITEM_ID] },
];

const ELIGIBLE_GUARD_REPORT = buildEvidenceGuardReport({
  snapshot: { sourceItemId: ITEM_ID, contentHash: HASH },
  evidence: { evidenceId: ITEM_ID, excerptText: 'متن شاهد آزمایشی', excerptTruncated: false },
  draftClaims: ELIGIBLE_CLAIMS,
  draftHeadlineFa: 'تیتر خام',
  draftSummaryFa: LONG_SUMMARY,
  draftSourceItemId: ITEM_ID,
});

/**
 * ADR-0086 §2 — the fact-guard report the auto-gate reads. The
 * evidence-guard alone is NOT enough: the gate's report basis reads
 * `document.factGuard`, and a draft without one is `refused`
 * (`report_absent`) — the bridge's ADR-0082 rebuild would have to
 * rescue it. Production drafts carry the fact-guard from the
 * prepare-draft commit, so the eligible fixture carries it too.
 */
const ELIGIBLE_FACT_GUARD_REPORT = buildFactGuardReport({
  snapshot: { sourceItemId: ITEM_ID, contentHash: HASH },
  evidence: { evidenceId: ITEM_ID, excerptText: 'متن شاهد آزمایشی', excerptTruncated: false },
  draftClaims: ELIGIBLE_CLAIMS,
  draftHeadlineFa: 'تیتر خام',
  draftSummaryFa: LONG_SUMMARY,
  draftSourceItemId: ITEM_ID,
});

function buildRawDraftJson(): string {
  // The REAL stored shape: the bare inner document, exactly what the
  // prepare-draft handler stores (canonicalizeJson(document.document)).
  return JSON.stringify(
    buildDraftDocument({
      sourceItemId: ITEM_ID,
      sourceName: 'منبع رسمی',
      excerpt: { text: 'متن شاهد آزمایشی', truncated: false },
      semanticDraft: {
        headlineFa: 'تیتر خام',
        summaryFa: 'خلاصهٔ خام',
        claims: [{ text: 'ادعای مدل', evidenceIds: [ITEM_ID] }],
      },
      evidenceGuard: GUARD_REPORT,
      candidateDiscovery: NO_CANDIDATES_REPORT,
      candidateAssessment: NO_CANDIDATES_ASSESSMENT,
      entityMentions: NO_MENTIONS_REPORT,
      eventRelation: DISABLED_EVENT_RELATION_REPORT,
    }).document,
  );
}

function buildEligibleRawDraftJson(): string {
  // The ag2-eligible raw draft for the BRIDGE tests only: 3 distinct
  // claims, the long summary, and a verdict — so the gate passes and
  // the draft actually reaches the rewrite seam. The handler tests
  // keep the thin `buildRawDraftJson` (they pin its raw values).
  return JSON.stringify(
    buildDraftDocument({
      sourceItemId: ITEM_ID,
      sourceName: 'منبع رسمی',
      excerpt: { text: fullArticleBody('متن شاهد آزمایشی'), truncated: false },
      semanticDraft: {
        headlineFa: 'تیتر خام',
        summaryFa: LONG_SUMMARY,
        verdict: 'برداشت پایانی: خبر ارزش دنبال‌کردن دارد.',
        claims: ELIGIBLE_CLAIMS,
      },
      evidenceGuard: ELIGIBLE_GUARD_REPORT,
      candidateDiscovery: NO_CANDIDATES_REPORT,
      candidateAssessment: NO_CANDIDATES_ASSESSMENT,
      entityMentions: NO_MENTIONS_REPORT,
      eventRelation: DISABLED_EVENT_RELATION_REPORT,
      factGuard: ELIGIBLE_FACT_GUARD_REPORT,
    }).document,
  );
}

const VALID_REWRITE_JSON = JSON.stringify({
  headlineFa: 'تیتر بازنویسی‌شده',
  // ADR-0086 §2: the rewritten summary stays ag2-eligible (5 sentences,
  // 110 words) so a rewritten draft genuinely passes the gate — a thin
  // rewritten summary would fail the summary floor and never reach the
  // publish seam, and the bridge test would pass vacuously. Phase 65
  // order 5: it is the REVOICED summary, not LONG_SUMMARY — an echo of
  // the raw summary is refused by the dryness guard.
  summaryFa: REVOICED_SUMMARY,
  verdict: 'برداشت Soul: خبر ارزش دنبال‌کردن دارد.',
  categoryEmoji: '🔵',
  trustLabel: '#گزارش‌شده',
});

async function freshDb(executor: DbExecutor): Promise<void> {
  await applyMigrations(env.DB);
  for (const table of [
    'publication_messages',
    'publications',
    'audit_events',
    'admin_post_publications',
    'admin_post_approvals',
    'admin_post_preview_sessions',
    'admin_post_versions',
    'admin_post_drafts',
    'admin_action_tokens',
    'settings',
    'souls',
    'telegram_updates',
    'admins',
    'draft_revisions',
    'drafts',
    'ai_runs',
    'evidence',
    'claims',
    'story_fingerprints',
    'stories',
    'source_items',
    'sources',
    'jobs',
    'budgets',
  ]) {
    await executor.run({ sql: `DELETE FROM ${table}` });
  }
}

async function seedStoryAndDraft(
  executor: DbExecutor,
  input: { draftId?: string; status?: string; documentJson?: string } = {},
): Promise<void> {
  const draftId = input.draftId ?? DRAFT_ID;
  const documentJson = input.documentJson ?? buildRawDraftJson();
  await executor.run({
    sql: `INSERT INTO stories (id, story_key, status, trust_status, content_type,
            priority, confidence, first_seen_at, last_evidence_at, version, created_at, updated_at)
          VALUES (?, ?, 'draftable', 'reported', 'official_news', 50, 0, ?, ?, 1, ?, ?)`,
    params: [STORY_ID, `story-key-${draftId}`, NOW, NOW, NOW, NOW],
  });
  await executor.run({
    sql: `INSERT INTO drafts (id, story_id, status, language, layout, title, document_json,
            facts_json, warnings_json, ai_run_id, version, created_by, created_at, updated_at)
          VALUES (?, ?, ?, 'fa', ?, 'تیتر خام', ?, '[]', '[]', NULL, 1, 'test', ?, ?)`,
    params: [
      draftId,
      STORY_ID,
      input.status ?? 'ready',
      EDITORIAL_DRAFT_LAYOUT,
      documentJson,
      NOW,
      NOW,
    ],
  });
}

async function seedSoulPointer(executor: DbExecutor): Promise<void> {
  await executor.run({
    sql: `INSERT INTO settings (key, value_json, schema_version, updated_by, updated_at)
          VALUES ('soul.current_version', '{"version": 1}', 1, NULL, ?)`,
    params: [NOW],
  });
}

/**
 * The rewrite commit (and the standalone ai_runs record) is fenced on
 * job ownership: a `claimed` jobs row with attempts = generation and a
 * live lease. Without it the fenced batch writes zero rows and the
 * handler honestly retries — so the harness claims the job first,
 * exactly like the engine's atomic claim would.
 */
async function seedClaimedJob(
  executor: DbExecutor,
  jobId: string,
  generation: number,
): Promise<void> {
  await executor.run({
    sql: `INSERT INTO jobs (id, type, status, priority, run_after, attempts, max_attempts,
            lease_until, idempotency_key, payload_json, created_at, updated_at)
          VALUES (?, 'editorial.rewrite_draft', 'claimed', 50, ?, ?, 10, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET status = 'claimed', attempts = excluded.attempts,
            lease_until = excluded.lease_until, updated_at = excluded.updated_at`,
    params: [
      jobId,
      NOW,
      generation,
      NOW + 60_000,
      `test-${jobId}`,
      JSON.stringify({ draftId: DRAFT_ID }),
      NOW,
      NOW,
    ],
  });
}

function createFakeGeminiPort(outcomes: readonly AiCallOutcome[]): AiProviderPort {
  const queue = [...outcomes];
  return {
    provider: 'gemini',
    async complete(_input) {
      const next = queue.shift();
      if (next === undefined) {
        throw new Error('fake port exhausted its scripted outcomes');
      }
      return next;
    },
  };
}

interface RewriteHarness {
  readonly executor: DbExecutor;
  readonly clock: MutableClock;
  runHandler: (overrides?: {
    portOutcomes?: readonly AiCallOutcome[];
    rewriteEnabled?: boolean;
    jobId?: string;
    generation?: number;
    draftId?: string;
  }) => Promise<{ kind: string; reasonCode?: string; retryAfterMs?: number }>;
  readDraft: () => Promise<{ status: string; documentJson: string; title: string } | null>;
  countAiRuns: (task?: string) => Promise<number>;
}

async function createHarness(): Promise<RewriteHarness> {
  const clock = fixedClock(NOW);
  const executor = createDbExecutor(env.DB, { clock });
  await freshDb(executor);
  return {
    executor,
    clock,
    async runHandler(overrides = {}) {
      const jobId = overrides.jobId ?? JOB_ID;
      const generation = overrides.generation ?? 1;
      await seedClaimedJob(executor, jobId, generation);
      const port = createFakeGeminiPort(
        overrides.portOutcomes ?? [{ kind: 'ok', rawText: VALID_REWRITE_JSON }],
      );
      // A manual deadline scheduler that never fires (the slice09
      // pattern): the fake clock sits in 2023 while real time is 2026,
      // so a real setTimeout would see the 60 s wall deadline as
      // already expired and fail every call as skipped_deadline.
      const live = new Set<() => void>();
      const service = createAiRewriteService({
        config: {
          aiEnabled: true,
          geminiEnabled: true,
          rewriteEnabled: true,
          geminiApiKeyPresent: true,
          // The fixture wires ONLY the Gemini port — no Workers AI binding.
          workersAiBindingPresent: false,
        },
        executor,
        ports: { gemini: port },
        clock,
        logger,
        deadlineScheduler: (callback) => {
          live.add(callback);
          return () => {
            live.delete(callback);
          };
        },
      });
      const handler = createEditorialRewriteDraftHandler({
        executor,
        rewriteService: service,
        rewriteEnabled: overrides.rewriteEnabled ?? true,
        nowMs: () => clock.now(),
        logger,
      });
      const outcome = await handler.execute({
        jobId,
        generation,
        payload: { draftId: overrides.draftId ?? DRAFT_ID },
      });
      return outcome as { kind: string; reasonCode?: string; retryAfterMs?: number };
    },
    async readDraft() {
      const draft = await findDraftById(executor, DRAFT_ID);
      if (draft === null) {
        return null;
      }
      const row = await executor.first<{ title: string }>({
        sql: `SELECT title FROM drafts WHERE id = ?`,
        params: [DRAFT_ID],
      });
      return { status: draft.status, documentJson: draft.document_json, title: row?.title ?? '' };
    },
    async countAiRuns(task = 'news_rewrite') {
      const row = await executor.first<{ n: number }>({
        sql: `SELECT COUNT(*) AS n FROM ai_runs WHERE task = ?`,
        params: [task],
      });
      return row?.n ?? 0;
    },
  };
}

function parseStoredDocument(documentJson: string): Record<string, unknown> {
  return JSON.parse(documentJson) as Record<string, unknown>;
}

describe('rewrite_draft over real D1 (ADR-0070 §4/§5)', () => {
  let harness: RewriteHarness;

  beforeEach(async () => {
    harness = await createHarness();
    await seedStoryAndDraft(harness.executor);
  });

  it('rewrites a ready draft: fenced document + news_rewrite ai_runs row', async () => {
    const outcome = await harness.runHandler();
    expect(outcome.kind).toBe('success');

    const draft = await harness.readDraft();
    expect(draft?.status).toBe('ready');
    expect(draft?.title).toBe('تیتر بازنویسی‌شده');
    const document = parseStoredDocument(draft?.documentJson ?? '');
    expect(document['headlineFa']).toBe('تیتر بازنویسی‌شده');
    expect(document['summaryFa']).toBe(REVOICED_SUMMARY);
    expect(document['rawHeadlineFa']).toBe('تیتر خام');
    expect(document['rawSummaryFa']).toBe('خلاصهٔ خام');
    // ADR-0086 §3: the Soul verdict lands on the document; the seed
    // carried no verdict, so there is no rawVerdict to preserve.
    expect(document['verdict']).toBe('برداشت Soul: خبر ارزش دنبال‌کردن دارد.');
    expect(document['rawVerdict']).toBeUndefined();
    expect(document['soulForm']).toEqual({ categoryEmoji: '🔵', trustLabel: '#گزارش‌شده' });
    const rewrite = document['rewrite'] as Record<string, unknown>;
    expect(rewrite['status']).toBe('rewritten');
    expect(rewrite['model']).toBe('gemini-3.5-flash-lite');
    expect(rewrite['promptVersion']).toBe('pixel-news-rewrite-v10');
    expect(rewrite['soulVersion']).toBe('v1');
    expect(rewrite['attempts']).toBe(1);
    // Claims are untouched: the rewrite re-voices, it never re-extracts.
    const claims = document['modelClaims'] as readonly { text: string }[];
    expect(claims).toHaveLength(1);
    expect(claims[0]?.text).toBe('ادعای مدل');

    expect(await harness.countAiRuns('news_rewrite')).toBe(1);
    const run = await harness.executor.first<{
      status: string;
      model: string;
      prompt_version: string;
      error_code: string | null;
    }>({
      sql: `SELECT status, model, prompt_version, error_code FROM ai_runs WHERE task = 'news_rewrite'`,
    });
    expect(run?.status).toBe('succeeded');
    expect(run?.model).toBe('gemini-3.5-flash-lite');
    expect(run?.prompt_version).toBe('pixel-news-rewrite-v10');
    expect(run?.error_code).toBeNull();
  });

  it('a second execution writes nothing twice (idempotent retry)', async () => {
    expect((await harness.runHandler()).kind).toBe('success');
    const afterFirst = await harness.readDraft();
    expect((await harness.runHandler({ generation: 2 })).kind).toBe('success');
    const afterSecond = await harness.readDraft();
    expect(afterSecond?.documentJson).toBe(afterFirst?.documentJson);
    expect(afterSecond?.title).toBe(afterFirst?.title);
    expect(await harness.countAiRuns('news_rewrite')).toBe(1);
  });

  it('a terminal draft refuses with zero writes', async () => {
    await harness.executor.run({
      sql: `UPDATE drafts SET status = 'rejected' WHERE id = ?`,
      params: [DRAFT_ID],
    });
    const outcome = await harness.runHandler();
    expect(outcome.kind).toBe('success');
    const draft = await harness.readDraft();
    expect(draft?.status).toBe('rejected');
    expect(draft?.documentJson).toBe(buildRawDraftJson());
    expect(await harness.countAiRuns('news_rewrite')).toBe(0);
  });

  it('ADR-0094: an approved draft rewrites (the human path waits on it)', async () => {
    await harness.executor.run({
      sql: `UPDATE drafts SET status = 'approved' WHERE id = ?`,
      params: [DRAFT_ID],
    });
    const outcome = await harness.runHandler();
    expect(outcome.kind).toBe('success');
    const draft = await harness.readDraft();
    expect(draft?.status).toBe('approved');
    const document = parseStoredDocument(draft?.documentJson ?? '');
    expect((document['rewrite'] as Record<string, unknown>)['status']).toBe('rewritten');
    expect(document['headlineFa']).toBe('تیتر بازنویسی‌شده');
    expect(await harness.countAiRuns('news_rewrite')).toBe(1);
  });

  it('ADR-0094: an auto_approved draft rewrites (bridged while the flag was off)', async () => {
    await harness.executor.run({
      sql: `UPDATE drafts SET status = 'auto_approved' WHERE id = ?`,
      params: [DRAFT_ID],
    });
    const outcome = await harness.runHandler();
    expect(outcome.kind).toBe('success');
    const draft = await harness.readDraft();
    expect(draft?.status).toBe('auto_approved');
    const document = parseStoredDocument(draft?.documentJson ?? '');
    expect((document['rewrite'] as Record<string, unknown>)['status']).toBe('rewritten');
    expect(document['headlineFa']).toBe('تیتر بازنویسی‌شده');
    expect(await harness.countAiRuns('news_rewrite')).toBe(1);
  });

  it('a missing draft is permanent, with zero provider calls', async () => {
    const outcome = await harness.runHandler({
      draftId: 'edd_does_not_exist',
      portOutcomes: [{ kind: 'ok', rawText: VALID_REWRITE_JSON }],
    });
    expect(outcome.kind).toBe('permanent');
    expect(outcome.reasonCode).toBe('editorial_rewrite_draft_missing');
    expect(await harness.countAiRuns('news_rewrite')).toBe(0);
  });

  it('an unparsable document is permanent, with zero provider calls', async () => {
    await harness.executor.run({
      sql: `UPDATE drafts SET document_json = ? WHERE id = ?`,
      params: ['{not json', DRAFT_ID],
    });
    const outcome = await harness.runHandler();
    expect(outcome.kind).toBe('permanent');
    expect(outcome.reasonCode).toBe('editorial_rewrite_document_invalid');
    expect(await harness.countAiRuns('news_rewrite')).toBe(0);
  });

  it('flag off at execution does zero work', async () => {
    const outcome = await harness.runHandler({ rewriteEnabled: false });
    expect(outcome.kind).toBe('success');
    const draft = await harness.readDraft();
    expect(draft?.documentJson).toBe(buildRawDraftJson());
    expect(await harness.countAiRuns('news_rewrite')).toBe(0);
  });

  it('quota_denied defers to the next Tehran midnight without consuming an attempt', async () => {
    await harness.executor.run({
      sql: `INSERT INTO budgets (scope, budget_key, bucket_date, requests, input_tokens,
              output_tokens, bytes_transferred, updated_at)
            VALUES ('ai', 'gemini', ?, 40, 0, 0, 0, ?)`,
      params: [tehranBudgetDay(NOW), NOW],
    });
    const outcome = await harness.runHandler();
    expect(outcome.kind).toBe('retry');
    expect(outcome.retryAfterMs).toBe(msUntilNextBudgetResume(NOW));
    // ADR-0097 §4 — the reason code MUST be job_budget_parked: the
    // engine honors a retryAfter floor past its 1h backoff cap ONLY for
    // that code (ADR-0083). With the generic code the midnight deferral
    // was clamped to 1h and the job re-ran hourly, burning attempts.
    expect(outcome.reasonCode).toBe('job_budget_parked');
    // NO document write: the spent count does not move.
    const draft = await harness.readDraft();
    expect(draft?.documentJson).toBe(buildRawDraftJson());
    expect(draft?.title).toBe('تیتر خام');
    // The denial IS observed: one failed news_rewrite row.
    expect(await harness.countAiRuns('news_rewrite')).toBe(1);
    const run = await harness.executor.first<{ status: string; error_code: string }>({
      sql: `SELECT status, error_code FROM ai_runs WHERE task = 'news_rewrite'`,
    });
    expect(run?.status).toBe('failed');
    expect(run?.error_code).toBe('budget_denied');
  });

  it('a reserve-window denial (34 charged) defers as budget_pressure, also without consuming an attempt', async () => {
    // Effective autonomous cap is 40 − 6 = 34: with 34 charged the
    // authorization denies INSIDE the reserve window (34 ≤ count < 40).
    await harness.executor.run({
      sql: `INSERT INTO budgets (scope, budget_key, bucket_date, requests, input_tokens,
              output_tokens, bytes_transferred, updated_at)
            VALUES ('ai', 'gemini', ?, 34, 0, 0, 0, ?)`,
      params: [tehranBudgetDay(NOW), NOW],
    });
    const outcome = await harness.runHandler();
    expect(outcome.kind).toBe('retry');
    expect(outcome.retryAfterMs).toBe(msUntilNextBudgetResume(NOW));
    // ADR-0097 §4 — same midnight-floor reason code as the quota path.
    expect(outcome.reasonCode).toBe('job_budget_parked');
    // NO document write: the spent count does not move.
    const draft = await harness.readDraft();
    expect(draft?.documentJson).toBe(buildRawDraftJson());
    expect(draft?.title).toBe('تیتر خام');
    // The denial IS observed: one failed news_rewrite row, error
    // budget_pressure (not the terminal budget_denied).
    expect(await harness.countAiRuns('news_rewrite')).toBe(1);
    const run = await harness.executor.first<{ status: string; error_code: string }>({
      sql: `SELECT status, error_code FROM ai_runs WHERE task = 'news_rewrite'`,
    });
    expect(run?.status).toBe('failed');
    expect(run?.error_code).toBe('budget_pressure');
  });

  it('a safety refusal marks the draft failed and the bridge never bridges it', async () => {
    // The bridge gates BEFORE the rewrite seam, so the draft must be
    // ag2-eligible first — a thin draft would fail the gate and never
    // reach the failedRewrite count this test pins.
    await harness.executor.run({
      sql: `UPDATE drafts SET document_json = ? WHERE id = ?`,
      params: [buildEligibleRawDraftJson(), DRAFT_ID],
    });
    const outcome = await harness.runHandler({ portOutcomes: [{ kind: 'refused' }] });
    expect(outcome.kind).toBe('success');
    const draft = await harness.readDraft();
    const document = parseStoredDocument(draft?.documentJson ?? '');
    const rewrite = document['rewrite'] as Record<string, unknown>;
    expect(rewrite['status']).toBe('failed');
    expect(rewrite['reason']).toBe('provider_safety_refusal');
    expect(document['headlineFa']).toBe('تیتر خام'); // failed: raw text untouched

    await seedSoulPointer(harness.executor);
    const report = await bridgeReadyDrafts({
      executor: harness.executor,
      destination: DESTINATION,
      mode: 'auto',
      nowMs: NOW,
      rewriteRequired: true,
      logger,
    });
    expect(report.kind).toBe('bridged');
    if (report.kind === 'bridged') {
      expect(report.failedRewrite).toBe(1);
      expect(report.deferredRewrite).toBe(0);
      expect(report.enqueued).toBe(0);
    }
    expect((await harness.readDraft())?.status).toBe('ready');
  });
});

describe('bridge rewrite seam over real D1 (ADR-0070 §4)', () => {
  let harness: RewriteHarness;

  beforeEach(async () => {
    harness = await createHarness();
    await seedStoryAndDraft(harness.executor, { documentJson: buildEligibleRawDraftJson() });
    await seedSoulPointer(harness.executor);
  });

  async function bridge(): Promise<{ deferredRewrite: number; failedRewrite: number }> {
    const report = await bridgeReadyDrafts({
      executor: harness.executor,
      destination: DESTINATION,
      mode: 'auto',
      nowMs: NOW,
      rewriteRequired: true,
      logger,
    });
    expect(report.kind).toBe('bridged');
    if (report.kind !== 'bridged') {
      return { deferredRewrite: -1, failedRewrite: -1 };
    }
    return { deferredRewrite: report.deferredRewrite, failedRewrite: report.failedRewrite };
  }

  it('defers an un-rewritten draft and leaves it ready', async () => {
    const counts = await bridge();
    expect(counts.deferredRewrite).toBe(1);
    expect(counts.failedRewrite).toBe(0);
    expect((await harness.readDraft())?.status).toBe('ready');
  });

  it('a rewritten draft passes the seam (no longer deferred)', async () => {
    expect((await harness.runHandler()).kind).toBe('success');
    const counts = await bridge();
    expect(counts.deferredRewrite).toBe(0);
    expect(counts.failedRewrite).toBe(0);
  });

  it('flag off behaves exactly as today: the raw draft is not deferred', async () => {
    const report = await bridgeReadyDrafts({
      executor: harness.executor,
      destination: DESTINATION,
      mode: 'auto',
      nowMs: NOW,
      logger,
    });
    expect(report.kind).toBe('bridged');
    if (report.kind === 'bridged') {
      expect(report.deferredRewrite).toBe(0);
      expect(report.failedRewrite).toBe(0);
    }
  });
});

/**
 * Phase 77 — the live 2026-12-14 stuck shape: every ready draft in D1
 * was rewrite-failed at attempts=2 (deadline x3, provider_unavailable
 * x1) with its initial job SUCCEEDED, so the bridge skipped it forever
 * and a re-enqueue resolved the dead job. Recovery must be a new
 * round-seeded job, only after the backoff, only for recoverable
 * reasons, only behind the existing freshness/gate order, and bounded
 * at 5 invocations total — never raw.
 */
describe('Phase 77 rewrite recovery over real D1', () => {
  let harness: RewriteHarness;
  const MINUTE = 60_000;

  beforeEach(async () => {
    harness = await createHarness();
    await seedStoryAndDraft(harness.executor, { documentJson: buildEligibleRawDraftJson() });
    await seedSoulPointer(harness.executor);
  });

  async function setFailed(input: {
    reason: string;
    attempts?: number;
    failedAtMs?: number;
    documentJson?: string;
  }): Promise<void> {
    const document = parseStoredDocument(input.documentJson ?? buildEligibleRawDraftJson());
    document['rewrite'] = {
      status: 'failed',
      model: 'gemini',
      promptVersion: 'pixel-news-rewrite-v5',
      soulVersion: 'v1',
      attempts: input.attempts ?? 2,
      failedAtMs: input.failedAtMs ?? NOW - 31 * MINUTE,
      reason: input.reason,
    };
    await harness.executor.run({
      sql: `UPDATE drafts SET document_json = ? WHERE id = ?`,
      params: [JSON.stringify(document), DRAFT_ID],
    });
  }

  /** The initial job exactly as production left it: real deterministic
   * id + key, status succeeded (it marked the draft failed). */
  async function seedSucceededInitialJob(): Promise<string> {
    const jobId = await rewriteJobIdForDraft(DRAFT_ID);
    await harness.executor.run({
      sql: `INSERT INTO jobs (id, type, status, priority, run_after, attempts, max_attempts,
              lease_until, idempotency_key, payload_json, created_at, updated_at)
            VALUES (?, 'editorial.rewrite_draft', 'succeeded', 50, ?, 2, 10, NULL, ?, ?, ?, ?)`,
      params: [
        jobId,
        NOW - 60 * MINUTE,
        await editorialRewriteDraftIdempotencyKey(DRAFT_ID),
        JSON.stringify({ draftId: DRAFT_ID }),
        NOW - 60 * MINUTE,
        NOW - 31 * MINUTE,
      ],
    });
    return jobId;
  }

  async function rewriteJobs(): Promise<readonly { id: string; status: string }[]> {
    const rows = await harness.executor.query<{ id: string; status: string }>({
      sql: `SELECT id, status FROM jobs WHERE type = 'editorial.rewrite_draft' ORDER BY created_at, id`,
    });
    return rows.rows;
  }

  async function bridge() {
    const report = await bridgeReadyDrafts({
      executor: harness.executor,
      destination: DESTINATION,
      mode: 'auto',
      nowMs: NOW,
      rewriteRequired: true,
      logger,
    });
    expect(report.kind).toBe('bridged');
    if (report.kind !== 'bridged') throw new Error('bridge skipped');
    return report;
  }

  it.each(['deadline_exceeded', 'provider_unavailable'])(
    'due failed attempts=2 (%s) behind a succeeded job gets ONE new round job, idempotently',
    async (reason) => {
      await setFailed({ reason });
      const initialId = await seedSucceededInitialJob();

      const report = await bridge();
      expect(report.deferredRewrite).toBe(1);
      expect(report.failedRewrite).toBe(0);
      expect(report.enqueued).toBe(0); // never bridged raw
      const recoveryId = await rewriteJobIdForDraft(DRAFT_ID, undefined, 2);
      expect(recoveryId).not.toBe(initialId);
      expect(await rewriteJobs()).toEqual(
        expect.arrayContaining([
          { id: initialId, status: 'succeeded' },
          { id: recoveryId, status: 'pending' },
        ]),
      );
      expect(await rewriteJobs()).toHaveLength(2);

      // The next 5-minute pass derives the SAME round job, not a storm.
      await bridge();
      expect(await rewriteJobs()).toHaveLength(2);
      expect((await harness.readDraft())?.status).toBe('ready');
    },
  );

  it('not due yet (backoff running): no job, draft waits', async () => {
    await setFailed({ reason: 'deadline_exceeded', failedAtMs: NOW - 29 * MINUTE });
    await seedSucceededInitialJob();
    const report = await bridge();
    expect(report.failedRewrite).toBe(1);
    expect(report.deferredRewrite).toBe(0);
    expect(await rewriteJobs()).toHaveLength(1);
  });

  it.each([
    { label: 'safety refusal', reason: 'provider_safety_refusal', attempts: 2 },
    { label: 'auth failure', reason: 'provider_auth_failed', attempts: 2 },
    { label: 'total cap spent', reason: 'deadline_exceeded', attempts: 5 },
  ])('never recovers: $label', async ({ reason, attempts }) => {
    await setFailed({ reason, attempts, failedAtMs: NOW - 24 * 60 * MINUTE });
    await seedSucceededInitialJob();
    const report = await bridge();
    expect(report.failedRewrite).toBe(1);
    expect(report.enqueued).toBe(0);
    expect(await rewriteJobs()).toHaveLength(1);
    // And the handler refuses it too, even if a job is planted.
    const before = (await harness.readDraft())?.documentJson;
    expect((await harness.runHandler({ portOutcomes: [] })).kind).toBe('success');
    expect((await harness.readDraft())?.documentJson).toBe(before);
    expect(await harness.countAiRuns('news_rewrite')).toBe(0);
  });

  it('a due failure that no longer passes the gate gets no recovery (gate order kept)', async () => {
    await setFailed({ reason: 'deadline_exceeded', documentJson: buildRawDraftJson() });
    await seedSucceededInitialJob();
    const report = await bridge();
    expect(report.deferredRewrite).toBe(0);
    expect(await rewriteJobs()).toHaveLength(1);
  });

  it('the handler runs a due recovery: rewritten at attempts=3', async () => {
    await setFailed({ reason: 'provider_unavailable' });
    const recoveryId = await rewriteJobIdForDraft(DRAFT_ID, undefined, 2);
    const outcome = await harness.runHandler({ jobId: recoveryId });
    expect(outcome.kind).toBe('success');
    const document = parseStoredDocument((await harness.readDraft())?.documentJson ?? '');
    const rewrite = document['rewrite'] as Record<string, unknown>;
    expect(rewrite['status']).toBe('rewritten');
    expect(rewrite['attempts']).toBe(3);
    expect(document['headlineFa']).toBe('تیتر بازنویسی‌شده');
    expect(await harness.countAiRuns('news_rewrite')).toBe(1);
  });

  it('a failed recovery re-fails with a fresh failedAtMs and the job completes (no in-job loop)', async () => {
    await setFailed({ reason: 'deadline_exceeded' });
    const outcome = await harness.runHandler({
      jobId: await rewriteJobIdForDraft(DRAFT_ID, undefined, 2),
      portOutcomes: [{ kind: 'deadline_exceeded' }],
    });
    expect(outcome.kind).toBe('success'); // not a 5-minute engine retry
    const document = parseStoredDocument((await harness.readDraft())?.documentJson ?? '');
    const rewrite = document['rewrite'] as Record<string, unknown>;
    expect(rewrite['status']).toBe('failed');
    expect(rewrite['attempts']).toBe(3);
    expect(rewrite['reason']).toBe('deadline_exceeded');
    expect(rewrite['failedAtMs']).toBe(NOW);
    expect(document['headlineFa']).toBe('تیتر خام'); // raw untouched, never published
    // Immediately re-run: backoff (1h at attempts=3) not elapsed, zero calls.
    expect((await harness.runHandler({ jobId: 'edrw_planted', portOutcomes: [] })).kind).toBe(
      'success',
    );
    expect(await harness.countAiRuns('news_rewrite')).toBe(1);
  });

  it('an open circuit retries the same job after the cooldown, consuming no invocation', async () => {
    await setFailed({ reason: 'deadline_exceeded' });
    for (let i = 0; i < 5; i += 1) {
      await recordAiCircuitBreakerFailure(harness.executor, NOW, 'gemini');
    }
    const before = (await harness.readDraft())?.documentJson;
    const outcome = await harness.runHandler({
      jobId: await rewriteJobIdForDraft(DRAFT_ID, undefined, 2),
      portOutcomes: [],
    });
    expect(outcome.kind).toBe('retry');
    expect(outcome.retryAfterMs).toBe(AI_CIRCUIT_BREAKER_COOLDOWN_MS);
    expect((await harness.readDraft())?.documentJson).toBe(before);
    expect(await harness.countAiRuns('news_rewrite')).toBe(0);
  });

  it('auth failure is terminal at once, not a pending retry', async () => {
    const outcome = await harness.runHandler({ portOutcomes: [{ kind: 'auth_failed' }] });
    expect(outcome.kind).toBe('success');
    const document = parseStoredDocument((await harness.readDraft())?.documentJson ?? '');
    const rewrite = document['rewrite'] as Record<string, unknown>;
    expect(rewrite['status']).toBe('failed');
    expect(rewrite['reason']).toBe('provider_auth_failed');
    expect(rewrite['attempts']).toBe(1);
  });

  it('human-approval sweep: an approved due failure gets the recovery job, no publication', async () => {
    await setFailed({ reason: 'deadline_exceeded' });
    await seedSucceededInitialJob();
    await harness.executor.run({
      sql: `UPDATE drafts SET status = 'approved' WHERE id = ?`,
      params: [DRAFT_ID],
    });
    const swept = await sweepHumanApprovedDrafts({
      executor: harness.executor,
      destination: DESTINATION,
      mode: 'auto',
      nowMs: NOW,
      rewriteEnabled: true,
      logger,
    });
    expect(swept.rewriteJobsEnsured).toBe(1);
    expect(swept.failedRewrite).toBe(0);
    expect(swept.enqueued).toBe(0);
    expect(await rewriteJobs()).toHaveLength(2);
    expect(await rewriteJobs()).toContainEqual({
      id: await rewriteJobIdForDraft(DRAFT_ID, undefined, 2),
      status: 'pending',
    });
  });
});

describe('Phase 82 — msg 106 shape: stale claims never rewritten', () => {
  it('recovery of a pre-v8 draft with inverted claims retires it, zero Gemini calls', async () => {
    const harness = await createHarness();
    const doc = JSON.parse(buildRawDraftJson()) as Record<string, unknown>;
    doc['headlineFa'] = 'FURIA قهرمان ماینر شد';
    doc['modelClaims'] = [
      {
        text: 'FURIA با نتیجه 2-0 NAVI را در فینال برد و قهرمان شد',
        evidenceIds: [ITEM_ID],
        status: 'unverified',
      },
    ];
    (doc['sourceReport'] as Record<string, unknown>)['excerptText'] =
      'FURIA beat THE ONE 2-0 in the semifinal to reach a second straight Major final, where they will face NAVI.';
    doc['rewrite'] = {
      status: 'failed',
      reason: 'deadline_exceeded',
      attempts: 3,
      failedAtMs: NOW - 3 * 60 * 60 * 1000,
      promptVersion: 'pixel-news-rewrite-v6',
      soulVersion: 'v1',
    };
    await seedStoryAndDraft(harness.executor, { documentJson: JSON.stringify(doc) });
    await harness.executor.run({
      sql: `INSERT INTO ai_runs (id, task, provider, model, prompt_version, input_hash, status,
              latency_ms, input_tokens, output_tokens, error_code, error_message, created_at, completed_at)
            VALUES ('run-old', 'news_draft', 'workers-ai', 'm', 'pixel-news-draft-v7', 'h',
              'succeeded', 1, 1, 1, NULL, NULL, ?, ?)`,
      params: [NOW, NOW],
    });
    await harness.executor.run({
      sql: `UPDATE drafts SET ai_run_id = 'run-old' WHERE id = ?`,
      params: [DRAFT_ID],
    });
    expect((await harness.runHandler({ portOutcomes: [] })).kind).toBe('success');
    const rewrite = parseStoredDocument((await harness.readDraft())?.documentJson ?? '')[
      'rewrite'
    ] as Record<string, unknown>;
    expect(rewrite['status']).toBe('failed');
    expect(rewrite['reason']).toBe('stale_draft_prompt');
    expect(await harness.countAiRuns('news_rewrite')).toBe(0);
  });

  it('claimsContradicted refuses every model; one ai_runs row per real Gemini call', async () => {
    const harness = await createHarness();
    await seedStoryAndDraft(harness.executor);
    const bad = JSON.stringify({ ...JSON.parse(VALID_REWRITE_JSON), claimsContradicted: true });
    await harness.runHandler({
      portOutcomes: [
        { kind: 'ok', rawText: bad, usage: { inputTokens: 10, outputTokens: 5 } },
        { kind: 'ok', rawText: bad },
        { kind: 'ok', rawText: bad },
      ],
    });
    const doc = parseStoredDocument((await harness.readDraft())?.documentJson ?? '');
    expect((doc['rewrite'] as Record<string, unknown>)['status']).not.toBe('rewritten');
    expect(doc['headlineFa']).toBe('تیتر خام');
    expect(await harness.countAiRuns('news_rewrite')).toBe(3);
    const rows = await harness.executor.query<{ model: string }>({
      sql: `SELECT model FROM ai_runs WHERE task = 'news_rewrite'`,
    });
    expect(new Set(rows.rows.map((r) => r.model)).size).toBe(3);
  });
});
