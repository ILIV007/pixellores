import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyMigrations } from '../helpers/migrations';
import worker from '../../src/entrypoints/worker';
import {
  createTestEnv,
  createTestExecutionContext,
  createTestScheduledController,
} from '../helpers/test-env';
import type { WorkerEnv } from '../../src/shared/types/env';
import { runBridgeTick } from '../../src/application/publishing/bridge-tick';
import { createLogger } from '../../src/observability/logger';
import type { DbExecutor } from '../../src/adapters/db/db-executor';

/**
 * ADR-0098 quiet hours: 02:00–07:00 Tehran the background is OFF. Wrangler
 * declares no cron in that window; these tests pin the code gates behind it
 * (quiet cron/queue = zero downstream calls), the ungated manual path, and
 * bounded 07:00 resumption of durable rows acked overnight.
 */
const MIN = 60_000;
/** 2026-12-12 h:m Asia/Tehran (fixed UTC+03:30). */
const at = (h: number, m = 0) => Date.UTC(2026, 11, 12, h, m) - 210 * MIN;

afterEach(() => vi.restoreAllMocks());
beforeEach(async () => {
  await applyMigrations(env.DB);
  await env.DB.prepare('DELETE FROM jobs').run();
});

/** Enabled engine whose D1/queues only count (and refuse) calls. */
function countingEnv() {
  const prepare = vi.fn(() => {
    throw new Error('d1 must not be touched');
  });
  const send = vi.fn(async () => {});
  const workerEnv: WorkerEnv = {
    ...createTestEnv(),
    JOBS_ENABLED: 'true',
    DB: { prepare } as unknown as D1Database,
    JOBS: { send } as unknown as Queue<unknown>,
    DLQ: { send } as unknown as Queue<unknown>,
  };
  return { workerEnv, prepare, send };
}

describe('quiet hours 02:00-07:00 Tehran', () => {
  it('cron: 02:00 and 06:59 touch nothing; 01:59 and 07:00 run', async () => {
    for (const [time, quiet] of [
      [at(1, 59), false],
      [at(2), true],
      [at(6, 59), true],
      [at(7), false],
    ] as const) {
      const { workerEnv, prepare, send } = countingEnv();
      vi.spyOn(Date, 'now').mockReturnValue(time);
      await worker.scheduled(
        createTestScheduledController('*/5 * * * *', time),
        workerEnv,
        createTestExecutionContext(),
      );
      if (quiet) {
        expect(prepare).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      } else {
        expect(prepare.mock.calls.length).toBeGreaterThan(0);
      }
    }
  });

  it('queue: quiet deliveries ack with zero D1; active deliveries consume', async () => {
    const batch = (ack: () => void, retry: () => void) =>
      ({
        queue: 'pixel-jobs-preview',
        messages: [
          {
            id: 'm1',
            body: {
              version: 1,
              jobId: 'job-1',
              type: 'jobs.maintenance_heartbeat',
              attempt: 1,
              traceId: 't1',
            },
            ack,
            retry,
          },
        ],
        ackAll: () => {},
        retryAll: () => {},
      }) as unknown as MessageBatch<unknown>;

    vi.spyOn(Date, 'now').mockReturnValue(at(3));
    const quiet = countingEnv();
    const ack = vi.fn();
    const retry = vi.fn();
    await worker.queue(batch(ack, retry), quiet.workerEnv, createTestExecutionContext());
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(quiet.prepare).not.toHaveBeenCalled();

    vi.spyOn(Date, 'now').mockReturnValue(at(12));
    const active = countingEnv();
    await worker.queue(batch(vi.fn(), vi.fn()), active.workerEnv, createTestExecutionContext());
    expect(active.prepare.mock.calls.length).toBeGreaterThan(0);
  });

  it('manual Force tick path is not gated at 03:00', async () => {
    const query = vi.fn(async () => ({ rows: [], meta: { durationMs: 0, changes: 0 } }));
    const executor = { query } as unknown as DbExecutor;
    await runBridgeTick({
      executor,
      rewriteEnabled: false,
      panelEnabled: false,
      clock: { now: () => at(3) },
      logger: createLogger(),
      source: 'bot-panel',
    });
    // It read the publish mode instead of early-returning on the clock.
    expect(query.mock.calls.length).toBeGreaterThan(0);
  });

  it('07:00 resumes rows acked overnight: stranded queued + pending, bounded', async () => {
    for (const [id, status] of [
      ['quiet-queued', 'queued'],
      ['quiet-pending', 'pending'],
    ] as const) {
      await env.DB.prepare(
        `INSERT INTO jobs (id, type, status, priority, run_after, attempts, max_attempts,
          idempotency_key, payload_json, created_at, updated_at, dlq_delivered_at)
         VALUES (?, 'jobs.maintenance_heartbeat', ?, 50, ?, 0, 3, ?, '{}', ?, ?, NULL)`,
      )
        .bind(id, status, at(1, 55), `key-${id}`, at(1, 55), at(1, 55))
        .run();
    }
    vi.spyOn(Date, 'now').mockReturnValue(at(7));
    const wire: { jobId?: string }[] = [];
    const workerEnv: WorkerEnv = {
      ...createTestEnv(),
      JOBS_ENABLED: 'true',
      DB: env.DB,
      JOBS: {
        send: async (body: unknown) => {
          wire.push(body as { jobId?: string });
        },
      } as unknown as Queue<unknown>,
      DLQ: { send: async () => {} } as unknown as Queue<unknown>,
    };
    await worker.scheduled(
      createTestScheduledController('30,35,40,45,50,55 3 * * *', at(7)),
      workerEnv,
      createTestExecutionContext(),
    );
    expect(wire.map((w) => w.jobId).sort()).toEqual(['quiet-pending', 'quiet-queued']);
  });
});
