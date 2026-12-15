/**
 * Durable jobs engine (Phase 3 — ADR-0036): application-layer orchestration
 * over the typed D1 boundary and queue PRODUCER ports.
 *
 * Ports are injected (executor, queue producers, handlers, clock, random,
 * logger) so every decision path is testable offline with controlled fakes.
 * The engine NEVER executes work in dispatch paths (cron only sends bounded
 * references) and NEVER acknowledges uncertain completion as success
 * (ADR-0036 §4 decision table).
 *
 * NO-THROW CONSUMER CONTRACT (v1.3.1 final correction): `consumeMessage`
 * resolves ONE DeliveryAction for every input — the claimed execution and
 * its fenced terminal persistence run AWAITED inside the error boundary, so
 * a storage exception during the succeeded/retry_wait/dead_letter write
 * resolves the safe `retry` action with a stable code and never escapes as
 * a rejected promise. The queue entrypoint keeps its defensive backstop.
 *
 * Crash-window design (ADR-0036 §3):
 * - Durable row FIRST (`pending`), reference second — an enqueue
 *   failure/uncertainty leaves a recoverable `pending`/`retry_wait` row for
 *   the bounded cron scan.
 * - The `queued` marker is written only AFTER the queue accepted the send
 *   and is guarded by dispatchable statuses; a marker alone can never strand
 *   work (grace-window re-kick).
 * - DLQ delivery is reconciled from durable state (`dlq_delivered_at IS
 *   NULL`), never from in-memory knowledge.
 * - The ATTEMPT BUDGET is enforced AT the atomic claim/recovery boundary
 *   (ADR-0037): a spent-budget row dead-letters WITHOUT re-execution —
 *   a crashed generation can never burn an `max_attempts + 1`-th attempt.
 *
 * Logging: stable event names, counts, and authored codes only — never
 * payloads, envelope bodies, SQL text, or error strings (AGENTS.md §3,
 * ADR-0017/0022).
 *
 * Policy pause (Round 1.6 — ADR-0040, the D01 contract): job types mapped
 * by the explicit enablement policy (`domain/jobs/policy.ts`) whose gate is
 * off are PAUSED, never poisoned — the consumer acknowledges
 * `paused_by_policy` BEFORE the atomic claim (zero durable writes), and the
 * dispatch/recovery scans exclude the paused types IN SQL (zero scan-slot
 * cost, other types keep making progress). Schema-known handler-missing
 * types with their gate NOT holding them are a DISTINCT visible
 * `handler_misconfigured` class, never a silent pause. The gate snapshot is
 * per-invocation state supplied by `resolveJobsEngine`; absent (offline
 * harnesses) means every gate is ON: no pause or scan exclusion; the new
 * distinct handler_misconfigured class still applies.
 */
import type { Clock } from '../../shared/time/clock';
import type { IdGenerator } from '../../shared/ids/id';
import type { Logger } from '../../observability/logger';
import type { DbExecutor } from '../../adapters/db/db-executor';
import type { DlqProducerPort, JobsQueueProducerPort } from '../../adapters/queue/jobs-producer';
import {
  claimJob,
  completeJob,
  countPolicyPausedDue,
  countPolicyPausedExpiredClaims,
  createJob,
  findJobById,
  markDlqDelivered,
  markJobDeadLetter,
  markJobQueued,
  markJobRetryWait,
  reclaimExpiredClaims,
  scanDueJobs,
  scanPendingDlqDeliveries,
  scanStrandedQueuedJobs,
  type JobRow,
} from '../../adapters/db/job-store';
import { isAppError } from '../../shared/errors/app-error';
import { parseQueueEnvelope, type QueueEnvelope } from '../../domain/jobs/envelope';
import {
  canonicalizeJson,
  CreateJobInputSchema,
  parseJobPayload,
  PAYLOAD_SCHEMAS,
  type CreateJobInput,
} from '../../domain/jobs/payloads';
import {
  isHandlerMisconfigured,
  isPausedByPolicy,
  policyExcludedTypes,
  type JobsPolicyGates,
} from '../../domain/jobs/policy';
import {
  decideRetry,
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_BACKOFF_CAP_MS,
  type BackoffParams,
} from '../../domain/jobs/lifecycle';
import type { JobHandlerRegistry } from '../../domain/jobs/handler';
import type { JobErrorCode } from '../../domain/jobs/job-types';

/** Producer ports + infrastructure dependencies. */
export interface JobsEnginePorts {
  readonly executor: DbExecutor;
  readonly handlers: JobHandlerRegistry;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  /** Deterministic randomness for full-jitter backoff (tests inject fixed). */
  readonly random: () => number;
  readonly logger?: Logger;
  /** JOBS queue producer. Dispatch fails closed (recoverable) when absent. */
  readonly jobsProducer?: JobsQueueProducerPort;
  /** DLQ producer. Reconciliation skips sends (rows stay reconcilable) when absent. */
  readonly dlqProducer?: DlqProducerPort;
  /**
   * Per-invocation enablement-gate snapshot (Round 1.6 ADR-0040) — the
   * strictly parsed configuration flags, passed by `resolveJobsEngine` and
   * constant for the engine's lifetime (an environment variable never
   * changes inside a running invocation). ABSENT (direct offline
   * harnesses) behaves as if every gate is ON: no type is policy-paused
   * and scan filtering defaults remain unchanged. The new distinct
   * handler_misconfigured class still applies to missing known handlers.
   */
  readonly policyGates?: JobsPolicyGates;
}

/** Engine bounds (ADR-0036 §1/§3/§4 — reviewed constants). */
export interface JobsEngineBounds {
  readonly leaseMs: number;
  readonly dispatchBatch: number;
  readonly dlqReconcileBatch: number;
  readonly reclaimBatch: number;
  readonly dispatchGraceMs: number;
  readonly backoff: BackoffParams;
  readonly retryHintMaxSeconds: number;
}

export const DEFAULT_ENGINE_BOUNDS: JobsEngineBounds = {
  leaseMs: 2 * 60 * 1000,
  dispatchBatch: 25,
  dlqReconcileBatch: 25,
  reclaimBatch: 25,
  dispatchGraceMs: 15 * 60 * 1000, // ADR-0098: >> */5 cron, no duplicate queueing of in-flight work
  backoff: { baseMs: DEFAULT_BACKOFF_BASE_MS, capMs: DEFAULT_BACKOFF_CAP_MS },
  retryHintMaxSeconds: 3_600,
};

/** What the queue entrypoint must do with one delivered message. */
export type DeliveryAction =
  | { readonly action: 'ack'; readonly outcome: string }
  | { readonly action: 'retry'; readonly outcome: string; readonly delaySeconds?: number };

export interface DispatchSummary {
  readonly dueScanned: number;
  readonly strandedScanned: number;
  readonly dispatched: number;
  readonly markedQueued: number;
  readonly sendFailures: number;
  readonly poisonedUnregistered: number;
  /** Misconfiguration poisons (distinct visible class — never a pause). */
  readonly misconfiguredPoisoned: number;
  /** Due rows of policy-paused types: counted, never dispatched or written. */
  readonly policyPaused: number;
  /**
   * Expired claimed rows of policy-paused types observed by a COUNT
   * aggregate (one result, not a bound on physical rows scanned) — never selected, never mutated, never part of the active
   * recovery page (observability only, ADR-0040).
   */
  readonly pausedExpiredObserved: number;
  readonly reclaimedLeases: number;
  /** Spent-budget expired claims dead-lettered at the recovery boundary. */
  readonly reclaimedExhausted: number;
}

export interface DlqReconcileSummary {
  readonly scanned: number;
  readonly delivered: number;
  readonly sendFailures: number;
  readonly producerMissing: boolean;
}

export type CreateDurableJobResult =
  | { readonly kind: 'created'; readonly jobId: string }
  | { readonly kind: 'existing'; readonly jobId: string }
  | { readonly kind: 'conflict'; readonly jobId: string }
  | {
      readonly kind: 'rejected';
      readonly reason:
        'invalid_input' | 'unregistered_type' | 'payload_too_large' | 'payload_invalid';
    };

export interface JobsEngine {
  /**
   * Idempotently create a durable job (durable-create-FIRST discipline).
   * The type must be REGISTERED (implemented handler + payload schema);
   * anything else is rejected at the door — unknown types must never enter
   * the durable pipeline (ADR-0036 §7). The payload is canonicalized and
   * size-bounded before insert.
   */
  createDurableJob(input: CreateJobInput): Promise<CreateDurableJobResult>;
  /** Bounded cron dispatch pass (recover + dispatch; no execution). */
  dispatchDueJobs(nowMs?: number): Promise<DispatchSummary>;
  /** Bounded dead-letter → DLQ reconciliation pass. */
  reconcileDeadLetters(nowMs?: number): Promise<DlqReconcileSummary>;
  /** Resolve one delivered queue message into an ack/retry action. */
  consumeMessage(messageId: string, body: unknown, nowMs?: number): Promise<DeliveryAction>;
}

export function createJobsEngine(
  ports: JobsEnginePorts,
  bounds: JobsEngineBounds = DEFAULT_ENGINE_BOUNDS,
): JobsEngine {
  const { executor, handlers, idGenerator, clock, random, logger } = ports;

  // Enablement policy (Round 1.6 ADR-0040): the gate snapshot is fixed for
  // the engine's lifetime — it is resolved from the strictly parsed
  // configuration ONCE per invocation and never re-read. Absent snapshot
  // (direct offline harnesses) = every gate ON = no policy exclusions.
  const policyGates: JobsPolicyGates = ports.policyGates ?? { ingestionGateOn: true };
  const excludedTypes = policyExcludedTypes(policyGates);
  const pausedByPolicy = (jobType: string): boolean => isPausedByPolicy(jobType, policyGates);
  const misconfigured = (jobType: string): boolean =>
    isHandlerMisconfigured(jobType, handlers, policyGates);

  function logDebug(event: string, fields?: Record<string, unknown>): void {
    logger?.debug(event, fields);
  }

  function logWarn(event: string, fields?: Record<string, unknown>): void {
    logger?.warn(event, fields);
  }

  async function createDurableJob(input: CreateJobInput): Promise<CreateDurableJobResult> {
    const parsedInput = CreateJobInputSchema.safeParse(input);
    if (!parsedInput.success) {
      return { kind: 'rejected', reason: 'invalid_input' };
    }
    if (!PAYLOAD_SCHEMAS.has(parsedInput.data.type)) {
      return { kind: 'rejected', reason: 'unregistered_type' };
    }
    const payloadCheck = parseJobPayload(
      parsedInput.data.type,
      JSON.stringify(parsedInput.data.payload ?? {}),
    );
    if (!payloadCheck.ok) {
      return {
        kind: 'rejected',
        reason: payloadCheck.reason === 'payload_invalid' ? 'payload_invalid' : 'payload_too_large',
      };
    }
    let canonical: string;
    try {
      canonical = canonicalizeJson(parsedInput.data.payload ?? {});
    } catch {
      return { kind: 'rejected', reason: 'payload_invalid' };
    }
    if (canonical.length > 16_384) {
      return { kind: 'rejected', reason: 'payload_too_large' };
    }
    const result = await createJob(
      executor,
      {
        id: idGenerator.newId(),
        type: parsedInput.data.type,
        idempotencyKey: parsedInput.data.idempotencyKey,
        canonicalPayloadJson: canonical,
        priority: parsedInput.data.priority ?? 50,
        runAfterMs: parsedInput.data.runAfterMs ?? clock.now(),
        maxAttempts: parsedInput.data.maxAttempts ?? 3,
        aggregateType: parsedInput.data.aggregateType,
        aggregateId: parsedInput.data.aggregateId,
      },
      clock.now(),
    );
    if (result.kind === 'created') {
      logDebug('jobs.create.created');
    } else if (result.kind === 'existing') {
      logDebug('jobs.create.existing_idempotent');
    } else {
      logWarn('jobs.create.idempotency_conflict');
    }
    return result;
  }

  async function dispatchDueJobs(nowMsInput?: number): Promise<DispatchSummary> {
    const nowMs = nowMsInput ?? clock.now();

    // 1. Policy pause FIRST (Round 1.6 ADR-0040): with a gate off, the
    //    observability COUNT reports already-resolved policy exclusions BEFORE
    //    any recovery candidate is selected, then the recovery scan EXCLUDES
    //    the paused types IN SQL — paused expired claims are neither
    //    requeued nor dead-lettered while the gate is off (dormant), never
    //    consume an active recovery scan slot, and never reach exhaustion
    //    decisions. Enabled work is reached in the FIRST page (fairness).
    const pausedExpiredObserved = await countPolicyPausedExpiredClaims(
      executor,
      nowMs,
      excludedTypes,
    );
    // 2. Recover expired claims (bounded) so stranded executions re-enter
    //    the dispatchable pool — and spent-budget rows dead-letter at the
    //    recovery boundary WITHOUT re-execution (ADR-0037).
    const reclaimResult = await reclaimExpiredClaims(
      executor,
      nowMs,
      bounds.reclaimBatch,
      excludedTypes,
    );
    if (reclaimResult.reclaimed > 0 || reclaimResult.exhaustedToDeadLetter > 0) {
      logDebug('jobs.recover.leases_reclaimed', {
        count: reclaimResult.reclaimed,
        exhaustedToDeadLetter: reclaimResult.exhaustedToDeadLetter,
      });
    }

    // 3. Bounded, deterministic, indexed scans — policy-paused types are
    //    excluded IN SQL from BOTH pages, so a page full of paused rows can
    //    never starve other types of dispatch progress (ADR-0040).
    const due = await scanDueJobs(executor, nowMs, bounds.dispatchBatch, excludedTypes);
    const stranded = await scanStrandedQueuedJobs(
      executor,
      nowMs - bounds.dispatchGraceMs,
      bounds.dispatchBatch,
      excludedTypes,
    );
    const policyPaused = await countPolicyPausedDue(executor, nowMs, excludedTypes);
    const selected = mergeDispatchCandidates(due, stranded, bounds.dispatchBatch);

    let dispatched = 0;
    let markedQueued = 0;
    let sendFailures = 0;
    let poisonedUnregistered = 0;
    let misconfiguredPoisoned = 0;
    let producerMissingReported = false;

    for (const row of selected) {
      // Fail-safe poison: an unregistered type can never execute in this
      // deployment — dead-letter it at the scan (no queue round trip, no
      // hot loop; DLQ reconciliation delivers the safe reference).
      if (!PAYLOAD_SCHEMAS.has(row.type)) {
        const poisoned = await markJobDeadLetter(
          executor,
          row.id,
          null,
          'job_type_unregistered',
          nowMs,
        );
        if (poisoned) {
          poisonedUnregistered += 1;
        }
        continue;
      }
      // Defense in depth (ADR-0040): the SQL filter above already excluded
      // paused types from both pages — this never fires through the scans.
      if (pausedByPolicy(row.type)) {
        continue;
      }
      // Distinct visible misconfiguration class (ADR-0040): the payload
      // schema is known, the handler is missing in THIS deployment, and no
      // policy gate holds the type — a wiring bug, poisoned pre-claim with
      // `handler_misconfigured`; never a silent pause.
      if (misconfigured(row.type)) {
        const poisoned = await markJobDeadLetter(
          executor,
          row.id,
          null,
          'handler_misconfigured',
          nowMs,
        );
        if (poisoned) {
          misconfiguredPoisoned += 1;
        }
        continue;
      }
      if (ports.jobsProducer === undefined) {
        // Fail closed: no dispatch, rows stay recoverable (pending/retry_wait).
        if (!producerMissingReported) {
          logWarn('jobs.dispatch.producer_missing');
          producerMissingReported = true;
        }
        sendFailures += 1;
        continue;
      }
      const envelope: QueueEnvelope = {
        version: 1,
        jobId: row.id,
        type: row.type,
        attempt: row.attempts + 1,
        traceId: idGenerator.newId(),
      };
      try {
        await ports.jobsProducer.send(envelope);
      } catch (error) {
        // Enqueue failed/unknown: the row REMAINS dispatchable (never marked
        // queued) and is re-dispatched by a later bounded scan (ADR-0036 §3).
        sendFailures += 1;
        logWarn('jobs.dispatch.enqueue_failed', {
          errorCode: isAppError(error) ? error.code : 'internal_error',
        });
        continue;
      }
      dispatched += 1;
      const marked = await markJobQueued(executor, row.id, nowMs);
      if (marked) {
        markedQueued += 1;
      }
      // A failed/absent marker is deliberately not an error: the row is
      // recoverable via the grace-window re-kick (window 2, ADR-0036 §3).
    }

    const summary: DispatchSummary = {
      dueScanned: due.length,
      strandedScanned: stranded.length,
      dispatched,
      markedQueued,
      sendFailures,
      poisonedUnregistered,
      misconfiguredPoisoned,
      policyPaused,
      pausedExpiredObserved,
      reclaimedLeases: reclaimResult.reclaimed,
      reclaimedExhausted: reclaimResult.exhaustedToDeadLetter,
    };
    logDebug('jobs.dispatch.pass', {
      dueScanned: summary.dueScanned,
      strandedScanned: summary.strandedScanned,
      dispatched: summary.dispatched,
      sendFailures: summary.sendFailures,
    });
    return summary;
  }

  async function reconcileDeadLetters(nowMsInput?: number): Promise<DlqReconcileSummary> {
    const nowMs = nowMsInput ?? clock.now();
    const pending = await scanPendingDlqDeliveries(executor, bounds.dlqReconcileBatch);
    let delivered = 0;
    let sendFailures = 0;
    let producerMissingReported = false;
    for (const row of pending) {
      if (ports.dlqProducer === undefined) {
        if (!producerMissingReported) {
          logWarn('jobs.dlq.producer_missing');
          producerMissingReported = true;
        }
        sendFailures += 1;
        continue;
      }
      try {
        await ports.dlqProducer.send({
          jobId: row.id,
          type: row.type,
          attempts: row.attempts,
          errorCode: row.last_error ?? 'job_exhausted',
          failedAtMs: row.updated_at,
        });
      } catch (error) {
        sendFailures += 1;
        logWarn('jobs.dlq.send_failed', {
          errorCode: isAppError(error) ? error.code : 'internal_error',
        });
        continue;
      }
      // Guarded confirmation: a crash between the send and this mark
      // produces ONE duplicate reference later — never a lost record.
      const confirmed = await markDlqDelivered(executor, row.id, nowMs);
      if (confirmed) {
        delivered += 1;
      }
    }
    return {
      scanned: pending.length,
      delivered,
      sendFailures,
      producerMissing: ports.dlqProducer === undefined,
    };
  }

  async function consumeMessage(
    messageId: string,
    body: unknown,
    nowMsInput?: number,
  ): Promise<DeliveryAction> {
    const nowMs = nowMsInput ?? clock.now();
    try {
      // 1. Envelope validation — poison MESSAGES are acked (retrying a
      //    message that can never parse only creates hot loops). The
      //    durable job (if any) remains recoverable: dispatch always sends
      //    FRESH envelopes.
      const parsed = parseQueueEnvelope(body);
      if (!parsed.ok) {
        return { action: 'ack', outcome: `poison_${parsed.reason}` };
      }
      const envelope = parsed.envelope;

      // 2. Durable row lookup — D1 owns type, lifecycle, attempts, schedule.
      const row = await findJobById(executor, envelope.jobId);
      if (row === null) {
        return { action: 'ack', outcome: 'job_missing' };
      }
      if (envelope.attempt !== row.attempts + 1) {
        // Informational anomaly only (ADR-0036 §5): a stale/forged envelope
        // can never override row values or bypass run_after.
        logDebug('jobs.msg.attempt_mismatch', { messageId });
      }

      // 3. Terminal / reserved rows: never executable, safe to acknowledge.
      if (row.status === 'succeeded') {
        return { action: 'ack', outcome: 'duplicate_completed' };
      }
      if (row.status === 'dead_letter') {
        return { action: 'ack', outcome: 'dead_lettered' };
      }
      if (row.status === 'cancelled') {
        return { action: 'ack', outcome: 'cancelled' };
      }
      if (row.status === 'failed') {
        return { action: 'ack', outcome: 'reserved_failed' };
      }

      // 4. Payload validation BEFORE claiming (poison jobs fail safe here;
      //    payload_json is immutable so the pre-claim parse is authoritative).
      const payload = parseJobPayload(row.type, row.payload_json);
      if (!payload.ok) {
        const errorCode: JobErrorCode =
          payload.reason === 'unregistered_type' ? 'job_type_unregistered' : 'job_payload_invalid';
        const poisoned = await markJobDeadLetter(executor, row.id, null, errorCode, nowMs);
        if (poisoned) {
          logWarn('jobs.msg.poisoned_job', { messageId });
          return { action: 'ack', outcome: `poisoned_${errorCode}` };
        }
        // Lost the guarded transition (a concurrent claim won): resolve as
        // transient pressure — the new owner or a later pass settles it.
        return { action: 'retry', outcome: 'poison_transition_lost' };
      }

      // 4.5 POLICY PAUSE (Round 1.6 ADR-0040 — the D01 contract) — BEFORE
      //     the atomic claim, BEFORE any attempt burn, BEFORE any poison.
      //     The decision uses the DURABLE row type (never the untrusted
      //     queue envelope type). A valid known paused job is acknowledged
      //     `paused_by_policy` with ZERO durable writes: status, attempts,
      //     lease, schedule and error/exhaustion information stay exactly
      //     as they are; the next dispatch pass once the gate is back ON
      //     resumes it (bounded resumption — pending/retry rows through the
      //     bounded pages, recovered claims first re-queued behind the
      //     stranded-queue grace).
      if (pausedByPolicy(row.type)) {
        logDebug('jobs.msg.paused_by_policy', { messageId });
        return { action: 'ack', outcome: 'paused_by_policy' };
      }
      // 4.6 DISTINCT visible misconfiguration class (ADR-0040): the payload
      //     schema is known, no policy gate holds the type, and THIS
      //     deployment has no handler — a wiring bug. Pre-claim poison with
      //     `handler_misconfigured` (never a silent pause, never the
      //     unknown-type code). The pause takes precedence: a paused type
      //     with a missing handler is expected gate-off operation.
      if (misconfigured(row.type)) {
        const poisoned = await markJobDeadLetter(
          executor,
          row.id,
          null,
          'handler_misconfigured',
          nowMs,
        );
        if (poisoned) {
          logWarn('jobs.msg.poisoned_job', { messageId });
          return { action: 'ack', outcome: 'poisoned_handler_misconfigured' };
        }
        return { action: 'retry', outcome: 'poison_transition_lost' };
      }

      // 5. Atomic claim — one winner, one generation award.
      const claim = await claimJob(executor, envelope.jobId, nowMs, bounds.leaseMs);
      switch (claim.kind) {
        case 'job_missing':
          return { action: 'ack', outcome: 'job_missing' };
        case 'duplicate_completed':
          return { action: 'ack', outcome: 'duplicate_completed' };
        case 'dead_lettered':
          return { action: 'ack', outcome: 'dead_lettered' };
        case 'cancelled':
          return { action: 'ack', outcome: 'cancelled' };
        case 'reserved_failed':
          return { action: 'ack', outcome: 'reserved_failed' };
        case 'not_due': {
          // D1 owns the schedule; cron re-kicks when due. Retry keeps
          // delivery pressure without false success.
          const remainingSeconds = Math.ceil((claim.runAfterMs - nowMs) / 1000);
          return {
            action: 'retry',
            outcome: 'not_due',
            delaySeconds: Math.min(bounds.retryHintMaxSeconds, Math.max(1, remainingSeconds)),
          };
        }
        case 'active_elsewhere':
          return { action: 'retry', outcome: 'active_elsewhere' };
        case 'budget_exhausted':
          // The claim boundary dead-lettered a spent-budget row BEFORE any
          // re-execution (ADR-0037). The durable write has landed — ack is
          // honest now; DLQ reconciliation delivers the safe reference.
          return { action: 'ack', outcome: 'job_dead_lettered' };
        case 'claimed':
          // AWAITED INSIDE the try (v1.3.1 final correction): the claimed
          // execution AND its fenced terminal persistence are part of this
          // engine's no-throw boundary. A storage exception thrown by the
          // succeeded/retry_wait/dead_letter write must resolve the safe
          // retry action HERE (stable code only) — a bare `return` would
          // escape the catch and hand the caller a rejected promise.
          return await executeClaimed(row, payload.payload, claim.generation, messageId, nowMs);
      }
    } catch (error) {
      // Storage failure or unexpected engine error: NEVER acknowledge —
      // preserve a recoverable delivery (redelivery or lease-expiry
      // reclaim settles it).
      logWarn('jobs.msg.consumer_error', {
        messageId,
        errorCode: isAppError(error) ? error.code : 'internal_error',
      });
      return { action: 'retry', outcome: 'consumer_error' };
    }
  }

  /** Execute a WON claim and persist the fenced terminal transition. */
  async function executeClaimed(
    row: JobRow,
    payload: unknown,
    generation: number,
    messageId: string,
    nowMs: number,
  ): Promise<DeliveryAction> {
    const handler = handlers.get(row.type);
    if (handler === undefined) {
      // Unreachable through createDurableJob (registration-checked) and
      // through the pre-claim policy layer (step 4.6 poisons a schema-known
      // handler-less type first); kept as fail-safe defense in depth with
      // the DISTINCT misconfiguration code (ADR-0040).
      const poisoned = await markJobDeadLetter(
        executor,
        row.id,
        generation,
        'handler_misconfigured',
        nowMs,
      );
      return poisoned
        ? { action: 'ack', outcome: 'poisoned_handler_misconfigured' }
        : { action: 'retry', outcome: 'poison_transition_lost' };
    }

    let outcome;
    try {
      outcome = await handler.execute({ jobId: row.id, generation, payload: payload as never });
    } catch {
      // Unexpected handler failure: transient internal error — reschedule
      // with backoff (never sleep, never blind-retry a permanent class).
      logWarn('jobs.msg.handler_threw', { messageId });
      outcome = { kind: 'retry', reasonCode: 'job_internal_error' } as const;
    }

    if (outcome.kind === 'success') {
      // Persist-before-ack: success is acknowledged ONLY after the fenced
      // terminal write durably landed.
      const completed = await completeJob(executor, row.id, generation, clock.now());
      return completed
        ? { action: 'ack', outcome: 'job_completed' }
        : { action: 'retry', outcome: 'completion_fence_lost' };
    }

    if (outcome.kind === 'permanent') {
      const dead = await markJobDeadLetter(
        executor,
        row.id,
        generation,
        outcome.reasonCode,
        clock.now(),
      );
      return dead
        ? { action: 'ack', outcome: 'job_dead_lettered' }
        : { action: 'retry', outcome: 'deadletter_fence_lost' };
    }

    const decision = decideRetry(
      'retryable',
      outcome.reasonCode,
      generation,
      row.max_attempts,
      outcome.retryAfterMs !== undefined
        ? { ...bounds.backoff, retryAfterFloorMs: outcome.retryAfterMs }
        : bounds.backoff,
      random,
    );
    if (decision.kind === 'exhausted') {
      const dead = await markJobDeadLetter(
        executor,
        row.id,
        generation,
        'job_exhausted',
        clock.now(),
      );
      return dead
        ? { action: 'ack', outcome: 'job_dead_lettered' }
        : { action: 'retry', outcome: 'deadletter_fence_lost' };
    }
    const scheduled = await markJobRetryWait(
      executor,
      row.id,
      generation,
      clock.now() + decision.delayMs,
      outcome.reasonCode,
      clock.now(),
    );
    return scheduled
      ? { action: 'ack', outcome: 'retry_scheduled' }
      : { action: 'retry', outcome: 'retry_schedule_not_persisted' };
  }

  return { createDurableJob, dispatchDueJobs, reconcileDeadLetters, consumeMessage };
}

/**
 * Merge due + stranded candidates deterministically:
 * `priority DESC, run_after ASC, id ASC` (Phase 93: priority was a
 * tie-break only, so old backlog always beat rewrites and fresh news),
 * deduplicated by id, capped.
 */
function mergeDispatchCandidates(
  due: readonly JobRow[],
  stranded: readonly JobRow[],
  cap: number,
): JobRow[] {
  const byId = new Map<string, JobRow>();
  for (const row of due) {
    byId.set(row.id, row);
  }
  for (const row of stranded) {
    if (!byId.has(row.id)) {
      byId.set(row.id, row);
    }
  }
  return [...byId.values()]
    .sort((a, b) => {
      if (a.priority !== b.priority) {
        return b.priority - a.priority;
      }
      if (a.run_after !== b.run_after) {
        return a.run_after - b.run_after;
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    })
    .slice(0, cap);
}
