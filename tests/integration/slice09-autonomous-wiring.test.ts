import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyMigrations } from '../helpers/migrations';
import { createDbExecutor, type DbExecutor } from '../../src/adapters/db/db-executor';
import { fixedClock, type MutableClock } from '../../src/shared/time/clock';
import type { DeadlineTimeoutScheduler } from '../../src/shared/time/deadline-wait';
import { createLogger, type LogSink } from '../../src/observability/logger';
import { createJobsEngine } from '../../src/application/jobs/engine';
import { createJobHandlerRegistry } from '../../src/domain/jobs/handler';
import { enqueueFreshSourceItems } from '../../src/application/editorial/enqueue-fresh-items';
import { bridgeReadyDrafts } from '../../src/application/publishing/auto-publish-bridge';
import { createEditorialPrepareDraftHandler } from '../../src/application/editorial/prepare-draft-handler';
import { createAiDraftService } from '../../src/application/ai/draft-service';
import type { AiCallOutcome, AiProviderPort } from '../../src/domain/ai/types';
import {
  createPublicationScheduler,
  createStoriesPolicyContextProvider,
  type PublicationChannelTransport,
} from '../../src/application/publishing/scheduler';
import {
  findPublicationById,
  listPublicationMessages,
} from '../../src/adapters/db/publication-outbox-store';
import { parseEmbeddedRegistry } from '../../src/domain/source/source-registry';
import { effectiveRegistry } from '../../src/domain/source/dead-sources';
import { withAdditionalSources } from '../../src/domain/source/additional-sources';
import { seedSourcesFromRegistry } from '../../src/adapters/db/source-registry-store';
import { readExplicitPublishMode } from '../../src/adapters/db/publishing-settings-store';
import { createMediaAssetStore } from '../../src/adapters/db/media-asset-store';
import { sha256Hex } from '../../src/shared/ids/idempotency-key';

/**
 * Slice 9 — the wired autonomous chain over REAL workerd D1, with the
 * ONLY artificial pieces being the provider PORT and the Telegram
 * TRANSPORT (zero network, zero live inference):
 *
 *   REAL source snapshots -> drain (Link 2) -> REAL durable jobs ->
 *   REAL prepare-draft handler (fact-guard riding the commit) -> bridge
 *   (Link 4: ag2 gate -> fenced auto_approved -> idempotent enqueue
 *   with the Soul stamp) -> REAL scheduler scan (Link 5) -> REAL
 *   rendered send through the FAKE transport -> REAL at-most-once
 *   ledger -> published.
 *
 * The slice-9 honesty boundary pinned here:
 *  - paused mode blocks EVERYTHING downstream: the bridge skips with
 *    zero writes and the scan is decision-only (zero sends); a missing
 *    mode row is paused, never the panel default `auto`;
 *  - a requires_review draft never reaches the outbox (it stays `ready`
 *    for the human path) and a refused draft likewise;
 *  - a publication without a resolvable Soul version is never created
 *    (the bridge skips the whole pass);
 *  - the enqueue carries `soul_version = 1` on every autonomous row.
 */

const NOW = 1_760_000_000_000;
/** Tehran 10:00:00 on 2023-11-15 — inside the morning_scan window (09:30–11:30). */
const NOW_MORNING = 1_700_029_800_000;
const SOURCE_ID = 'src-e2e-09';
const ITEM_A_ID = 'e2e09-item-a';
const ITEM_B_ID = 'e2e09-item-b';
const ITEM_A_TITLE = 'استودیوی نمونه از عرضهٔ نسخهٔ تازه خبر داد';
const ITEM_A_BODY =
  'استودیوی نمونه امروز اعلام کرد که نسخهٔ تازهٔ بازی نمونه با بخش داستانی گسترده و بهبود عملکرد منتشر شده است.';
const ITEM_B_TITLE = 'بستهٔ تازهٔ بازی دوم منتشر شد';
const ITEM_B_BODY =
  'استودیوی دوم امروز اعلام کرد که بستهٔ تازهٔ بازی دوم با مرحله‌های تازه و بهبود عملکرد منتشر شده است.';
const DESTINATION = '@pixel_channel_e2e09';

const logger = createLogger({ level: 'error', sink: (() => {}) as unknown as LogSink });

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
    'media_assets',
  ]) {
    await executor.run({ sql: `DELETE FROM ${table}` });
  }
}

async function seedSnapshot(executor: DbExecutor): Promise<void> {
  await executor.run({
    sql: `INSERT INTO sources (id, name, connector, lane, trust_tier, enabled, interval_seconds,
            priority, daily_request_budget, approval_policy, config_json, created_at, updated_at)
          VALUES (?, 'منبع رسمی آزمون ۰۹', 'rss', 'official', 96, 1, 300, 50, 300, 'threshold', '{}', ?, ?)`,
    params: [SOURCE_ID, NOW, NOW],
  });
  for (const [itemId, title, body, publishedAt] of [
    [ITEM_A_ID, ITEM_A_TITLE, ITEM_A_BODY, NOW - 2000],
    [ITEM_B_ID, ITEM_B_TITLE, ITEM_B_BODY, NOW - 1000],
  ] as const) {
    const contentHash = await sha256Hex(`${itemId}\u001f${title}\u001f${body}`);
    await executor.run({
      sql: `INSERT INTO source_items (id, source_id, external_id, canonical_url, title, body_excerpt,
              author, published_at, fetched_at, content_hash, raw_json, processing_status)
            VALUES (?, ?, ?, ?, ?, ?, 'نویسندهٔ آزمون', ?, ?, ?, ?, 'new')`,
      params: [
        itemId,
        SOURCE_ID,
        `${itemId}-ext`,
        `https://example.com/${itemId}`,
        title,
        body,
        publishedAt,
        NOW,
        contentHash,
        JSON.stringify({ imageUrl: `https://media.example/${itemId}.jpg` }),
      ],
    });
  }
}

async function seedSoulPointer(executor: DbExecutor): Promise<void> {
  await executor.run({
    sql: `INSERT INTO settings (key, value_json, schema_version, updated_by, updated_at)
          VALUES ('soul.current_version', '{"version": 1}', 1, NULL, ?)`,
    params: [NOW],
  });
}

interface ChainHarness {
  readonly executor: DbExecutor;
  readonly clock: MutableClock;
  readonly engine: ReturnType<typeof createJobsEngine>;
  readonly drainJobs: () => Promise<readonly string[]>;
  readonly listDrafts: () => Promise<readonly { readonly id: string; readonly status: string }[]>;
}

async function createChain(
  claimsByCallIndex: (callIndex: number) => readonly string[],
): Promise<ChainHarness> {
  const clock = fixedClock(NOW);
  const executor = createDbExecutor(env.DB, { clock });
  await freshDb(executor);
  await seedSnapshot(executor);

  const portCalls: { modelId: string }[] = [];
  const port: AiProviderPort = {
    provider: 'workers-ai',
    complete: async (input) => {
      const callIndex = portCalls.length;
      portCalls.push({ modelId: input.modelId });
      const userContent = input.messages.at(-1)?.content;
      const evidenceId =
        /شواهد غیرقابل‌اعتماد — شناسه: ([^\n]+)\n<<<SHAHED_SHOROO>>>/.exec(
          userContent ?? '',
        )?.[1] ?? 'missing-evidence-id';
      const outcome: AiCallOutcome = {
        kind: 'ok',
        // ADR-0086 §2/§3 — the traced draft is ag2-eligible: a
        // 5-sentence, 109-word summary (≥2 sentences, ≥100 words)
        // and a verdict.
        rawText: JSON.stringify({
          headlineFa: 'تیتر زنجیرهٔ سرتاسری ۰۹',
          summaryFa:
            'خبر تازه از دنیای بازی‌ها می‌آید و چند نکتهٔ مهم دارد که برای بازیکنان اهمیت دارد. ' +
            'نخست اینکه استودیوی سازنده نسخهٔ تازهٔ بازی نمونه را منتشر کرده و جزئیات تازه‌ای از گیم‌پلی را نشان داده است که پیش‌تر دیده نشده بود. ' +
            'دوم اینکه نسخهٔ تازه شامل بخش داستانی گسترده است و سازندگان می‌گویند تجربهٔ بازی روان‌تر و کامل‌تر شده است. ' +
            'سوم اینکه بهبود عملکرد در نسخهٔ تازه دیده می‌شود و بازیکنان می‌توانند انتظار تجربه‌ای پایدارتر را داشته باشند. ' +
            'در پایان باید گفت که این خبر نشان می‌دهد استودیو به بازخورد بازیکنان گوش داده و نسخهٔ تازه را با دقت بیشتری ساخته است و بازیکنان می‌توانند منتظر تجربه‌ای بهتر باشند.',
          verdict: 'برداشت پایانی: نسخهٔ تازه ارزش دنبال‌کردن دارد.',
          claims: claimsByCallIndex(callIndex).map((text) => ({
            text,
            evidenceIds: [evidenceId],
          })),
        }),
        usage: { inputTokens: 300, outputTokens: 90 },
      };
      return outcome;
    },
  };

  const live = new Set<() => void>();
  const schedule: DeadlineTimeoutScheduler = (callback) => {
    live.add(callback);
    return () => {
      live.delete(callback);
    };
  };

  const aiService = createAiDraftService({
    executor,
    ports: { 'workers-ai': port },
    clock,
    logger,
    config: {
      aiEnabled: true,
      geminiEnabled: false,
      workersAiBindingPresent: true,
      geminiApiKeyPresent: false,
    },
    deadlineScheduler: schedule,
  });

  const envelopes: unknown[] = [];
  let jobSeq = 0;
  const engine = createJobsEngine(
    {
      executor,
      handlers: createJobHandlerRegistry([
        createEditorialPrepareDraftHandler({
          executor,
          aiService,
          nowMs: () => clock.now(),
          logger,
          factGuard: { enabled: true },
        }),
      ] as never),
      idGenerator: { newId: () => `e2e09-job-${(jobSeq += 1)}` },
      clock,
      random: () => 1,
      logger,
      jobsProducer: {
        send: async (envelope: unknown) => {
          envelopes.push(envelope);
        },
      } as never,
      dlqProducer: { send: async () => undefined } as never,
      policyGates: { ingestionGateOn: true, editorialGateOn: true },
    },
    {
      leaseMs: 120_000,
      dispatchBatch: 25,
      dlqReconcileBatch: 25,
      reclaimBatch: 25,
      dispatchGraceMs: 60_000,
      backoff: { baseMs: 1, capMs: 3_600_000 },
      retryHintMaxSeconds: 3_600,
    },
  );

  let msgSeq = 0;
  const drainJobs = async (): Promise<readonly string[]> => {
    const outcomes: string[] = [];
    for (let guard = 0; guard < 10; guard += 1) {
      await engine.dispatchDueJobs();
      if (envelopes.length === 0) break;
      const envelope = envelopes.shift() as never;
      const action = (await engine.consumeMessage(`e2e09-msg-${(msgSeq += 1)}`, envelope)) as {
        action: string;
        outcome?: string;
      };
      outcomes.push(`${action.action}:${action.outcome ?? ''}`);
      if (action.action !== 'ack') break;
    }
    return outcomes;
  };

  const listDrafts = async () => {
    const rows = await executor.query<{ id: string; status: string }>({
      sql: `SELECT id, status FROM drafts ORDER BY created_at ASC`,
    });
    return rows.rows;
  };

  return { executor, clock, engine, drainJobs, listDrafts };
}

/** The GROUNDED claims: every word comes from the matching stored item body. */
const GROUNDED_CLAIM_A = 'نسخهٔ تازهٔ بازی نمونه منتشر شده است.';
const GROUNDED_CLAIM_B = 'بستهٔ تازهٔ بازی دوم منتشر شده است.';
/**
 * ADR-0079 §3.7a — the substance gate needs ≥3 grounded claims for
 * `eligible_auto`, so the eligible-path chains send three claims per
 * draft, each witnessed word-for-word in its item body.
 */
const GROUNDED_CLAIMS_A: readonly string[] = [
  GROUNDED_CLAIM_A,
  'بخش داستانی گسترده منتشر شده است.',
  'بهبود عملکرد منتشر شده است.',
];
const GROUNDED_CLAIMS_B: readonly string[] = [
  GROUNDED_CLAIM_B,
  'مرحله‌های تازه منتشر شده است.',
  'بهبود عملکرد منتشر شده است.',
];
/** The UNGROUNDED number: ۱۲۰ appears NOWHERE in either stored item body. */
const UNGROUNDED_CLAIM = 'بازی نمونه ۱۲۰ هزار بازیکن دارد.';

function makeTransport(
  messageIdStart: number,
): PublicationChannelTransport & { readonly calls: { readonly text: string }[] } {
  const calls: { readonly text: string }[] = [];
  let next = messageIdStart;
  return {
    calls,
    async sendMessageRich(input) {
      calls.push({ text: input.content.text });
      return { messageId: next++ };
    },
    // ADR-0086 §5: the full-chain send rides the photo path — the
    // caption is the rendered text (untrimmed: the fixture summary
    // fits the cap).
    async sendPhotoRich(input) {
      calls.push({ text: input.caption?.text ?? '' });
      return { messageId: next++ };
    },
  };
}

beforeEach(async () => {
  const prep = createDbExecutor(env.DB);
  await freshDb(prep);
});

describe('slice 9 — the wired autonomous chain', () => {
  it('drain: fresh items -> prepare_draft jobs (bounded, oldest-first, claimed once)', async () => {
    const chain = await createChain(() => GROUNDED_CLAIMS_A);
    // ADR-0088 §2: a template twin of A (the same headline shape from
    // a third studio) is held by the funnel's within-set near-dup
    // stage — title Jaccard 0.78, the review band — never silently
    // merged and never drafted; it stays `new` for a later pass.
    const twinId = 'e2e09-item-c';
    const twinTitle = 'استودیوی سوم از عرضهٔ نسخهٔ تازه خبر داد';
    const twinBody =
      'استودیوی سوم امروز اعلام کرد که نسخهٔ تازهٔ بازی سوم با بخش داستانی گسترده و بهبود عملکرد منتشر شده است.';
    const twinHash = await sha256Hex(`${twinId}\u001f${twinTitle}\u001f${twinBody}`);
    await chain.executor.run({
      sql: `INSERT INTO source_items (id, source_id, external_id, canonical_url, title, body_excerpt,
              author, published_at, fetched_at, content_hash, raw_json, processing_status)
            VALUES (?, ?, ?, ?, ?, ?, 'نویسندهٔ آزمون', ?, ?, ?, ?, 'new')`,
      params: [
        twinId,
        SOURCE_ID,
        `${twinId}-ext`,
        `https://example.com/${twinId}`,
        twinTitle,
        twinBody,
        NOW - 500,
        NOW,
        twinHash,
        JSON.stringify({}),
      ],
    });
    const first = await enqueueFreshSourceItems({
      executor: chain.executor,
      engine: chain.engine,
      nowMs: NOW,
      logger,
    });
    expect(first).toEqual({
      scanned: 3,
      enqueued: 2,
      alreadyQueued: 0,
      rejected: 0,
      filteredOffTopic: 0,
      filteredEntertainment: 0,
      heldNearDup: 1,
      filteredProvider: 0,
      conflicts: 0,
    });
    const statuses = await chain.executor.query<{ processing_status: string }>({
      sql: `SELECT processing_status FROM source_items ORDER BY published_at ASC`,
    });
    expect(statuses.rows).toEqual([
      { processing_status: 'queued' },
      { processing_status: 'queued' },
      // The twin stays `new` — held, not rejected, not queued.
      { processing_status: 'new' },
    ]);
    // The second pass re-scans the held twin ALONE — the funnel's
    // near-dup is within-set only, so with no twin in the set the item
    // is kept and drafts. The hold is a one-pass delay, never a
    // rejection; the deeper story-level dedup (if any) is the draft
    // handler's job, not the drain's.
    const second = await enqueueFreshSourceItems({
      executor: chain.executor,
      engine: chain.engine,
      nowMs: NOW,
      logger,
    });
    expect(second.scanned).toBe(1);
    expect(second.enqueued).toBe(1);
    expect(second.heldNearDup).toBe(0);
  });

  it('drain intake pre-filter (ADR-0086 §8): a toaster-shape item is rejected terminally with zero AI tokens; a free-game item is NOT filtered', async () => {
    const chain = await createChain(() => GROUNDED_CLAIMS_A);
    const toasterId = 'e2e09-item-toaster';
    const freeId = 'e2e09-item-free';
    for (const [itemId, title, body, publishedAt] of [
      [
        toasterId,
        'توستر تازه با ۵۰٪ تخفیف',
        'توستر تازه با تخفیف عرضه شد و قیمت آن کاهش یافت.',
        NOW - 600,
      ],
      [
        freeId,
        'بازی نمونه رایگان شد',
        'استودیو اعلام کرد بازی نمونه از امروز رایگان است و همه می‌توانند آن را دانلود کنند.',
        NOW - 500,
      ],
    ] as const) {
      const contentHash = await sha256Hex(`${itemId}\u001f${title}\u001f${body}`);
      await chain.executor.run({
        sql: `INSERT INTO source_items (id, source_id, external_id, canonical_url, title, body_excerpt,
                author, published_at, fetched_at, content_hash, raw_json, processing_status)
              VALUES (?, ?, ?, ?, ?, ?, 'نویسندهٔ آزمون', ?, ?, ?, ?, 'new')`,
        params: [
          itemId,
          SOURCE_ID,
          `${itemId}-ext`,
          `https://example.com/${itemId}`,
          title,
          body,
          publishedAt,
          NOW,
          contentHash,
          JSON.stringify({}),
        ],
      });
    }
    const report = await enqueueFreshSourceItems({
      executor: chain.executor,
      engine: chain.engine,
      nowMs: NOW,
      logger,
    });
    expect(report).toEqual({
      scanned: 4,
      // ADR-0088 §2 stage 3: the per-source cap (2) takes the two
      // oldest survivors (A, B); the free-game item is the third from
      // the same source, so it is NOT selected this pass — it stays
      // `new`, unfiltered, and drafts on the next pass.
      enqueued: 2,
      alreadyQueued: 0,
      rejected: 0,
      filteredOffTopic: 1,
      filteredEntertainment: 0,
      heldNearDup: 0,
      filteredProvider: 0,
      conflicts: 0,
    });
    const statuses = await chain.executor.query<{ id: string; processing_status: string }>({
      sql: `SELECT id, processing_status FROM source_items ORDER BY published_at ASC`,
    });
    expect(statuses.rows).toEqual([
      { id: ITEM_A_ID, processing_status: 'queued' },
      { id: ITEM_B_ID, processing_status: 'queued' },
      { id: toasterId, processing_status: 'rejected' },
      { id: freeId, processing_status: 'new' },
    ]);
    // Zero jobs for the toaster — it never reached the queue, so no AI
    // tokens were ever spent on it.
    const toasterJobs = await chain.executor.query<{ n: number }>({
      sql: `SELECT COUNT(*) AS n FROM jobs WHERE aggregate_id = ?`,
      params: [toasterId],
    });
    expect(toasterJobs.rows[0]?.n).toBe(0);
    // A second drain pass sees the unselected free-game item (still
    // `new`) and enqueues it — it was never filtered, only capped. The
    // toaster never re-enters.
    const second = await enqueueFreshSourceItems({
      executor: chain.executor,
      engine: chain.engine,
      nowMs: NOW,
      logger,
    });
    expect(second.scanned).toBe(1);
    expect(second.enqueued).toBe(1);
    expect(second.filteredOffTopic).toBe(0);
  });

  it('full chain: drain -> drafts -> bridge (Soul-stamped) -> scheduler scan -> published', async () => {
    const chain = await createChain((callIndex) =>
      callIndex === 0 ? GROUNDED_CLAIMS_A : GROUNDED_CLAIMS_B,
    );
    await seedSoulPointer(chain.executor);

    const drained = await enqueueFreshSourceItems({
      executor: chain.executor,
      engine: chain.engine,
      nowMs: NOW,
      logger,
    });
    expect(drained.enqueued).toBe(2);
    const outcomes = await chain.drainJobs();
    expect(outcomes.filter((entry) => entry.startsWith('ack'))).toHaveLength(2);

    const drafts = await chain.listDrafts();
    expect(drafts).toHaveLength(2);
    expect(drafts.every((draft) => draft.status === 'ready')).toBe(true);

    const bridged = await bridgeReadyDrafts({
      executor: chain.executor,
      destination: DESTINATION,
      mode: 'auto',
      nowMs: NOW_MORNING,
      logger,
    });
    expect(bridged).toEqual({
      kind: 'bridged',
      scanned: 2,
      approved: 2,
      enqueued: 2,
      duplicates: 0,
      requiresReview: 0,
      refused: 0,
      retiredStale: 0,
      reevaluated: 0,
      reevaluationSkipped: 0,
      deferredGuideLane: 0,
      deferredCategoryCap: 0,
      deferredRewrite: 0,
      failedRewrite: 0,
      rejectedOffTopic: 0,
      retiredGate: 0,
      rejected: 0,
      enqueuedPublications: [
        {
          publicationId: 'pub:auto:eddr_2c00aaf42a2fb18691f1fb8910c1ca71',
          draftId: 'eddr_2c00aaf42a2fb18691f1fb8910c1ca71',
        },
        {
          publicationId: 'pub:auto:eddr_469a67a4f02620fe5fe7f7f35140273f',
          draftId: 'eddr_469a67a4f02620fe5fe7f7f35140273f',
        },
      ],
    });
    expect((await chain.listDrafts()).every((draft) => draft.status === 'auto_approved')).toBe(
      true,
    );
    const publications = await chain.executor.query<{
      id: string;
      status: string;
      priority: number;
      approval_mode: string;
      soul_version: number | null;
    }>({
      sql: `SELECT id, status, priority, approval_mode, soul_version FROM publications ORDER BY created_at ASC`,
    });
    expect(publications.rows).toHaveLength(2);
    for (const row of publications.rows) {
      expect(row.status).toBe('pending');
      expect(row.priority).toBe(60); // ADR-0098 unknown emoji = P2
      expect(row.approval_mode).toBe('auto');
      expect(row.soul_version).toBe(1);
    }

    // THE REAL SCHEDULER (the only artificial piece: the transport).
    // ADR-0086 §5: the send rides the photo path — the seeded media
    // rows own the source items' imageUrls (uploaded, official, with
    // file_ids), and the scheduler is wired with the media-asset store.
    for (const itemId of [ITEM_A_ID, ITEM_B_ID] as const) {
      await chain.executor.run({
        sql: `INSERT INTO media_assets (id, type, canonical_url, mime_type, rights_status,
                telegram_file_id, status, created_at, updated_at)
              VALUES (?, 'photo', ?, 'image/jpeg', 'official', ?, 'uploaded', ?, ?)`,
        params: [
          `mda-${itemId}`,
          `https://media.example/${itemId}.jpg`,
          `file-${itemId}`,
          NOW_MORNING,
          NOW_MORNING,
        ],
      });
    }
    const transport = makeTransport(9001);
    const scanClock = fixedClock(NOW_MORNING);
    const scheduler = createPublicationScheduler({
      executor: chain.executor,
      destination: DESTINATION,
      transport,
      mediaAssets: createMediaAssetStore(chain.executor),
      sendGate: { enabled: true },
      contextProvider: createStoriesPolicyContextProvider(chain.executor),
      clock: scanClock,
      logger,
      scanLimit: 10,
    });
    // ADR-0098 P2: first sends, second waits anti-robot gap.
    const first = await scheduler.scanDuePublications();
    expect(first.details.map((detail) => detail.outcome)).toEqual(['sent', 'deferred_time']);
    expect(transport.calls).toHaveLength(1);
    // Advance past the latency (30–90 min) + the 30-minute P1 gap,
    // scanning until both are published (bounded rounds — the second
    // send waits for the gap; worst case 90 + 30 = 120 min, so the
    // loop covers 150 min).
    for (let round = 0; round < 10; round += 1) {
      scanClock.advance(15 * 60_000);
      await scheduler.scanDuePublications();
      const published = await chain.executor.query<{ n: number }>({
        sql: `SELECT COUNT(*) AS n FROM publications WHERE status = 'published'`,
      });
      if (published.rows[0]?.n === 2) break;
    }
    const published = await chain.executor.query<{ id: string; status: string }>({
      sql: `SELECT id, status FROM publications ORDER BY created_at ASC`,
    });
    expect(published.rows).toEqual([
      { id: publications.rows[0]!.id, status: 'published' },
      { id: publications.rows[1]!.id, status: 'published' },
    ]);
    expect(transport.calls).toHaveLength(2);
    // ADR-0071: the v3 render folds digits to Latin — the STORED
    // headline keeps its Persian digits (line 169), the SENT text does
    // not.
    expect(transport.calls[0]?.text).toContain('تیتر زنجیرهٔ سرتاسری \u206609\u2069');
    for (const row of publications.rows) {
      const found = await findPublicationById(chain.executor, row.id);
      expect(found?.status).toBe('published');
      const messages = await listPublicationMessages(chain.executor, row.id);
      expect(messages).toHaveLength(1);
      expect(messages[0]?.ordinal).toBe(0);
    }
  });

  it('bridge paused: zero writes, drafts stay ready; scan gate-off is decision-only', async () => {
    const chain = await createChain(() => GROUNDED_CLAIMS_A);
    await seedSoulPointer(chain.executor);
    // No mode row at all: the strict read is NULL (never the panel `auto`).
    expect(await readExplicitPublishMode(chain.executor)).toBeNull();

    await enqueueFreshSourceItems({
      executor: chain.executor,
      engine: chain.engine,
      nowMs: NOW,
      logger,
    });
    await chain.drainJobs();
    expect((await chain.listDrafts()).map((draft) => draft.status)).toEqual(['ready', 'ready']);

    const bridged = await bridgeReadyDrafts({
      executor: chain.executor,
      destination: DESTINATION,
      mode: 'paused',
      nowMs: NOW_MORNING,
      logger,
    });
    expect(bridged).toEqual({ kind: 'skipped', reason: 'mode_blocks_auto' });
    expect((await chain.listDrafts()).map((draft) => draft.status)).toEqual(['ready', 'ready']);
    const publications = await chain.executor.query<{ n: number }>({
      sql: `SELECT COUNT(*) AS n FROM publications`,
    });
    expect(publications.rows[0]?.n).toBe(0);

    const transport = makeTransport(9100);
    const scheduler = createPublicationScheduler({
      executor: chain.executor,
      destination: DESTINATION,
      transport,
      sendGate: { enabled: false },
      contextProvider: createStoriesPolicyContextProvider(chain.executor),
      clock: fixedClock(NOW_MORNING),
      logger,
      scanLimit: 10,
    });
    const report = await scheduler.scanDuePublications();
    expect(report.decisionOnly).toBe(true);
    expect(transport.calls).toHaveLength(0);
  });

  it('bridge requires_review: an ungrounded draft never reaches the outbox', async () => {
    const chain = await createChain(() => [UNGROUNDED_CLAIM]);
    await seedSoulPointer(chain.executor);
    await enqueueFreshSourceItems({
      executor: chain.executor,
      engine: chain.engine,
      nowMs: NOW,
      logger,
    });
    await chain.drainJobs();
    const drafts = await chain.listDrafts();
    expect(drafts).toHaveLength(2);
    expect(drafts.every((draft) => draft.status === 'ready')).toBe(true);

    const bridged = await bridgeReadyDrafts({
      executor: chain.executor,
      destination: DESTINATION,
      mode: 'auto',
      nowMs: NOW_MORNING,
      logger,
    });
    expect(bridged).toEqual({
      kind: 'bridged',
      scanned: 2,
      approved: 0,
      enqueued: 0,
      duplicates: 0,
      requiresReview: 2,
      refused: 0,
      retiredStale: 0,
      // ADR-0074: both drafts ARE re-evaluated (their stored reports
      // carry number_not_observed_in_evidence for ۱۲۰) — and the rebuild
      // still fails, because 120 appears in NO script in the excerpt.
      // Re-evaluation is honest, not laundering: the drafts stay out of
      // the outbox.
      reevaluated: 2,
      reevaluationSkipped: 0,
      deferredGuideLane: 0,
      deferredCategoryCap: 0,
      deferredRewrite: 0,
      failedRewrite: 0,
      rejectedOffTopic: 0,
      retiredGate: 0,
      rejected: 0,
      enqueuedPublications: [],
    });
    expect((await chain.listDrafts()).every((draft) => draft.status === 'ready')).toBe(true);
    const publications = await chain.executor.query<{ n: number }>({
      sql: `SELECT COUNT(*) AS n FROM publications`,
    });
    expect(publications.rows[0]?.n).toBe(0);
  });

  it('bridge soul unknown: no Soul version resolvable -> the whole pass skips', async () => {
    const chain = await createChain(() => GROUNDED_CLAIMS_A);
    // Deliberately NO soul pointer and NO souls rows.
    await enqueueFreshSourceItems({
      executor: chain.executor,
      engine: chain.engine,
      nowMs: NOW,
      logger,
    });
    await chain.drainJobs();
    expect((await chain.listDrafts()).map((draft) => draft.status)).toEqual(['ready', 'ready']);

    const bridged = await bridgeReadyDrafts({
      executor: chain.executor,
      destination: DESTINATION,
      mode: 'auto',
      nowMs: NOW_MORNING,
      logger,
    });
    expect(bridged).toEqual({ kind: 'skipped', reason: 'soul_version_unknown' });
    expect((await chain.listDrafts()).every((draft) => draft.status === 'ready')).toBe(true);
    const publications = await chain.executor.query<{ n: number }>({
      sql: `SELECT COUNT(*) AS n FROM publications`,
    });
    expect(publications.rows[0]?.n).toBe(0);
  });

  it('registry seeding: the effective registry seeds VGC / Gematsu / GameSpot disabled', async () => {
    const executor = createDbExecutor(env.DB);
    await freshDb(executor);
    const embedded = parseEmbeddedRegistry();
    expect(embedded.ok).toBe(true);
    if (!embedded.ok) return;
    const merged = withAdditionalSources(effectiveRegistry(embedded.registry));
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    await seedSourcesFromRegistry(executor, merged.registry, NOW);
    const rows = await executor.query<{ id: string; enabled: number; connector: string }>({
      sql: `SELECT id, enabled, connector FROM sources
             WHERE id IN ('vgc_news', 'gematsu_news', 'gamespot_news') ORDER BY id`,
    });
    expect(rows.rows).toEqual([
      { id: 'gamespot_news', enabled: 0, connector: 'rss' },
      { id: 'gematsu_news', enabled: 0, connector: 'rss' },
      { id: 'vgc_news', enabled: 0, connector: 'rss' },
    ]);
  });
});
