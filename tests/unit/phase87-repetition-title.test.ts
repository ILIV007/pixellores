import { describe, expect, it } from 'vitest';
import { createAiDraftService } from '../../src/application/ai/draft-service';
import {
  checkDraftSubstance,
  countMeaningfulDistinctClaims,
  declaresInsufficientEvidence,
  isGenericTautologyClaim,
} from '../../src/domain/editorial/draft-substance';
import { buildFactGuardReport } from '../../src/domain/editorial/fact-guard';
import { evaluateAutoPublishGate } from '../../src/domain/publishing/auto-gate';
import { checkRewriteRepetition } from '../../src/domain/ai/rewrite-guard';
import {
  AI_REWRITE_PROMPT_VERSION,
  buildNewsRewriteSystemPrompt,
  buildNewsRewriteUserPrompt,
} from '../../src/domain/ai/rewrite-prompt';
import { parseAiRewriteOutputJson } from '../../src/domain/ai/rewrite-schema';
import type { AiCallOutcome } from '../../src/domain/ai/types';
import { createLogger } from '../../src/observability/logger';

/**
 * Phase 87 (live msg 111, owner 2026-12-15): a 4,000-char Xbox Wire
 * interview (Game Awards reveal, Ivan Zorkic, preserved story with
 * expanded context, Bastila as deuteragonist, the rest of the cast,
 * Hale wanted immediately) extracted to Hale-returns plus a
 * future-release tautology, the raw summary declaring the evidence
 * insufficient — then a 16-word title, a 27-word body repeating it,
 * and eligible_short. Fixtures rebuilt from that diagnosis.
 */
const TITLE_111 =
  'Jennifer Hale دوباره برای صداپیشگی Bastila در ریمیک Star Wars: Knights of the Old Republic برمی‌گردد';
const BODY_111 =
  'Jennifer Hale دوباره برای صداپیشگی Bastila در ریمیک Star Wars: Knights of the Old Republic برمی‌گردد. این ریمیک در آینده منتشر می‌شود و هنوز تاریخ عرضه‌اش مشخص نیست.';
const CLAIMS_111 = [
  'Jennifer Hale برای صداپیشگی Bastila در ریمیک برمی‌گردد.',
  'ریمک در آینده منتشر می‌شود.',
];
const GOOD_CLAIMS = [
  'Jennifer Hale برای صداپیشگی Bastila در ریمیک برمی‌گردد.',
  'Ivan Zorkic می‌گوید داستان اصلی حفظ می‌شود ولی زمینه‌اش گسترده‌تر می‌شود.',
  'Bastila در نسخهٔ تازه deuteragonist قصه است.',
  'بقیهٔ بازیگرها در The Game Awards معرفی شدند.',
];

describe('phase87 rewrite prompt v8 + repetition guard', () => {
  it('prompt: complete title, checklist across title+body, each fact once', () => {
    expect(AI_REWRITE_PROMPT_VERSION).toBe('pixel-news-rewrite-v10');
    const system = buildNewsRewriteSystemPrompt();
    expect(system).toContain('دقیقاً یک بار در مجموع');
    expect(system).toContain('تیتر کامل و خوب و یک‌خطی است');
    expect(system).toContain('بدنه با جزئیات ملموس بعدی شروع');
    expect(system).toContain('تمیز و مرتب');
    expect(system).not.toContain('قلابِ کوتاه');
    expect(system).not.toContain('باید در summaryFa بیاید');
    const user = buildNewsRewriteUserPrompt({
      headlineFa: 'ت',
      summaryFa: 'خ',
      claimTexts: GOOD_CLAIMS,
      sourceName: 'Xbox Wire',
    });
    expect(user).toContain('دقیقاً یک بار در مجموع تیتر و بدنه');
  });

  it('msg 111 body repeating its title refuses', () => {
    expect(
      checkRewriteRepetition({
        headlineFa: TITLE_111,
        summaryFa: BODY_111,
        verdictFa: 'خبر خوبی برای طرفدارهاست و باید منتظر ماند.',
      }),
    ).toEqual({ ok: false, code: 'body_repeats_title' });
  });

  it('long game name plus substantial new detail passes', () => {
    expect(
      checkRewriteRepetition({
        headlineFa: TITLE_111,
        summaryFa:
          'در Star Wars: Knights of the Old Republic، Ivan Zorkic می‌گه تیم از همون اول صدای Hale رو می‌خواست و داستان اصلی حفظ می‌شه، ولی زمینه‌اش گسترده‌تر می‌شه. Bastila این بار deuteragonist قصه‌ست و بقیهٔ بازیگرها هم در The Game Awards معرفی شدن.',
        verdictFa: 'حالا سؤال اینه که ریتم مبارزات چقدر به حس قدیمی وفادار می‌مونه؟',
      }),
    ).toEqual({ ok: true });
  });

  it('duplicate sentences and a title-only verdict refuse', () => {
    expect(
      checkRewriteRepetition({
        headlineFa: 'تیتر کامل خبر تازهٔ استودیو',
        summaryFa:
          'استودیو امروز مراحل تازه و شخصیت‌های تازه‌ای برای بازی معرفی کرد. استودیو امروز مراحل تازه و شخصیت‌های تازه‌ای برای بازی معرفی کرد.',
        verdictFa: 'بازیکن‌ها این هفته چه انتخابی می‌کنن؟',
      }),
    ).toEqual({ ok: false, code: 'summary_sentence_repeated' });
    expect(
      checkRewriteRepetition({
        headlineFa: TITLE_111,
        summaryFa: 'Ivan Zorkic از حفظ داستان اصلی و گسترده‌تر شدن زمینهٔ قصه گفت.',
        verdictFa: 'Jennifer Hale دوباره برای صداپیشگی Bastila برمی‌گردد.',
      }),
    ).toEqual({ ok: false, code: 'verdict_repeats_summary' });
  });

  it('headline schema is one line', () => {
    const base = {
      headlineFa: TITLE_111,
      summaryFa: 'بدنهٔ خبر با جزئیات تازه.',
      verdict: 'زاویهٔ تازه؟',
      categoryEmoji: '🔵',
      trustLabel: '#رسمی',
      claimsContradicted: false,
    };
    expect(parseAiRewriteOutputJson(JSON.stringify(base)).ok).toBe(true);
    expect(
      parseAiRewriteOutputJson(JSON.stringify({ ...base, headlineFa: 'خط یک\nخط دو' })).ok,
    ).toBe(false);
  });
});

describe('phase87 extraction substance', () => {
  it('self-declared insufficiency, narrowly', () => {
    expect(declaresInsufficientEvidence('شواهد کافی برای خلاصه کردن خبر نیست.')).toBe(true);
    expect(declaresInsufficientEvidence('شواهد کافی برای تأیید این شایعه نیست.')).toBe(false);
  });

  it('tautology earns nothing; dated/platform releases stay real', () => {
    expect(isGenericTautologyClaim(CLAIMS_111[1]!)).toBe(true);
    expect(isGenericTautologyClaim('ریمک در آینده برای Xbox منتشر می‌شود.')).toBe(false);
    expect(isGenericTautologyClaim('ریمک پاییز 2027 منتشر می‌شود.')).toBe(false);
    expect(countMeaningfulDistinctClaims(CLAIMS_111)).toBe(1);
    expect(countMeaningfulDistinctClaims(GOOD_CLAIMS)).toBe(4);
  });

  it('rich under-extracted refuses; thin brief and rich complete pass', () => {
    const draft = { headlineFa: TITLE_111, summaryFa: BODY_111, claimTexts: CLAIMS_111 };
    expect(checkDraftSubstance({ evidenceChars: 4000, ...draft })).toBe(
      'rich_evidence_under_extracted',
    );
    expect(checkDraftSubstance({ evidenceChars: 900, ...draft })).toBeNull();
    expect(
      checkDraftSubstance({ evidenceChars: 4000, ...draft, claimTexts: GOOD_CLAIMS }),
    ).toBeNull();
    expect(
      checkDraftSubstance({
        evidenceChars: 900,
        ...draft,
        summaryFa: 'شواهد کافی برای خلاصه کردن خبر نیست.',
      }),
    ).toBe('insufficient_evidence_declared');
  });
});

async function runDraft(outcomes: AiCallOutcome[], evidenceText: string) {
  const queue = [...outcomes];
  const calls: { modelId: string; user: string }[] = [];
  const executor = {
    query: async () => ({ rows: [], meta: { durationMs: 0, changes: 0 } }),
    first: async () => null,
    run: async () => ({ durationMs: 0, changes: 1 }),
    batch: async (s: readonly unknown[]) => s.map(() => ({ durationMs: 0, changes: 1 })),
  } as never;
  const service = createAiDraftService({
    executor,
    ports: {
      'workers-ai': {
        provider: 'workers-ai',
        complete: async (input: { modelId: string; messages: readonly { content: string }[] }) => {
          calls.push({ modelId: input.modelId, user: input.messages[1]!.content });
          return queue.shift()!;
        },
      } as never,
    },
    clock: { now: () => 1_797_000_000_000 },
    logger: createLogger({ level: 'info', sink: () => undefined }),
    config: {
      aiEnabled: true,
      geminiEnabled: false,
      workersAiBindingPresent: true,
      geminiApiKeyPresent: false,
    },
  });
  const outcome = await service.generateNewsDraft({
    taskType: 'news_draft',
    locale: 'fa',
    evidence: [{ id: 'ev-1', text: evidenceText }],
  });
  return { outcome, calls };
}

const OK = (draft: unknown): AiCallOutcome => ({ kind: 'ok', rawText: JSON.stringify(draft) });
const draftOf = (claims: readonly string[], summaryFa = BODY_111) => ({
  headlineFa: TITLE_111,
  summaryFa,
  claims: claims.map((text) => ({ text, evidenceIds: ['ev-1'] })),
});
const RICH = 'Interview detail about the remake cast story and studio. '.repeat(70);
const B8 = '@cf/meta/llama-3.1-8b-instruct-fast';
const B70 = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

describe('phase87 draft ladder', () => {
  it('rich msg-111 extraction repairs on 8B with a substance instruction', async () => {
    const bad = draftOf(CLAIMS_111, 'شواهد کافی برای خلاصه کردن خبر نیست.');
    const { outcome, calls } = await runDraft([OK(bad), OK(draftOf(GOOD_CLAIMS))], RICH);
    expect(outcome.kind).toBe('draft');
    expect(calls.map((c) => c.modelId)).toEqual([B8, B8]);
    expect(calls[1]!.user).toContain('4-7 CONCRETE, DISTINCT claims');
    expect(outcome.attempts[0]?.rejectionCode).toBe('insufficient_evidence_declared');
  });

  it('still under-extracted repair falls to 70B; thin brief is one call', async () => {
    const bad = draftOf(CLAIMS_111);
    const rich = await runDraft([OK(bad), OK(bad), OK(draftOf(GOOD_CLAIMS))], RICH);
    expect(rich.calls.map((c) => c.modelId)).toEqual([B8, B8, B70]);
    expect(rich.outcome.attempts[0]?.rejectionCode).toBe('rich_evidence_under_extracted');
    const thin = await runDraft([OK(draftOf(GOOD_CLAIMS.slice(0, 2)))], RICH.slice(0, 900));
    expect(thin.outcome.kind).toBe('draft');
    expect(thin.calls).toHaveLength(1);
  });
});

function gateDoc(opts: {
  claims: readonly string[];
  excerpt: string;
  overrides?: Record<string, unknown>;
}): string {
  const claims = opts.claims.map((text) => ({ text, evidenceIds: ['src-item-1'] }));
  return JSON.stringify({
    schemaVersion: 1,
    headlineFa: TITLE_111,
    summaryFa:
      'Ivan Zorkic می‌گوید داستان اصلی حفظ می‌شود ولی زمینه‌اش گسترده‌تر می‌شود و تیم از اول صدای Hale را می‌خواست.',
    verdict: 'ریتم مبارزات چقدر به حس قدیمی وفادار می‌ماند؟',
    modelClaims: claims.map((c) => ({ ...c, claimType: 'source_report', status: 'unverified' })),
    sourceReport: {
      sourceItemId: 'src-item-1',
      sourceName: 'Xbox Wire',
      stance: 'mentions',
      excerptText: opts.excerpt,
      truncated: false,
    },
    factGuard: buildFactGuardReport({
      snapshot: { sourceItemId: 'src-item-1', contentHash: 'a'.repeat(64) },
      evidence: {
        evidenceId: 'src-item-1',
        excerptText: opts.claims.join(' '),
        excerptTruncated: false,
      },
      draftClaims: claims,
      draftHeadlineFa: TITLE_111,
      draftSummaryFa: 'خلاصهٔ آزمون.',
      draftSourceItemId: 'src-item-1',
    }),
    ...opts.overrides,
  });
}

describe('phase87 auto gate / stored queue', () => {
  const thinExcerpt = 'Evidence detail about the remake and the cast. '.repeat(20);
  it('rich two-claim is never eligible_short; thin two-claim still is', () => {
    expect(
      evaluateAutoPublishGate(gateDoc({ claims: GOOD_CLAIMS.slice(0, 2), excerpt: RICH })),
    ).toMatchObject({ kind: 'requires_review', reason: 'insufficient_claims' });
    expect(
      evaluateAutoPublishGate(gateDoc({ claims: GOOD_CLAIMS.slice(0, 2), excerpt: thinExcerpt })),
    ).toMatchObject({ kind: 'eligible_short' });
  });

  it('stored insufficiency and repetitive v7 rewrite refuse; clean v7 passes', () => {
    expect(
      evaluateAutoPublishGate(
        gateDoc({
          claims: GOOD_CLAIMS.slice(0, 2),
          excerpt: thinExcerpt,
          overrides: { rawSummaryFa: 'شواهد کافی برای خلاصه کردن خبر نیست.' },
        }),
      ),
    ).toMatchObject({ kind: 'refused', reason: 'insufficient_evidence_declared' });
    const rewritten = { status: 'rewritten', promptVersion: 'pixel-news-rewrite-v7' };
    expect(
      evaluateAutoPublishGate(
        gateDoc({
          claims: GOOD_CLAIMS.slice(0, 2),
          excerpt: thinExcerpt,
          overrides: { rewrite: rewritten, summaryFa: BODY_111 },
        }),
      ),
    ).toMatchObject({
      kind: 'refused',
      reason: 'repetitive_rewrite',
      detail: 'body_repeats_title',
    });
    expect(
      evaluateAutoPublishGate(
        gateDoc({
          claims: GOOD_CLAIMS.slice(0, 2),
          excerpt: thinExcerpt,
          overrides: { rewrite: rewritten },
        }),
      ),
    ).toMatchObject({ kind: 'eligible_short' });
  });
});
