import { describe, expect, it } from 'vitest';
import { renderEditorialPostText } from '../../src/domain/admin-post/editorial-post-render';
import { repairKnownNameSpellings } from '../../src/domain/ai/rewrite-guard';
import {
  AI_REWRITE_PROMPT_VERSION,
  buildNewsRewriteSystemPrompt,
} from '../../src/domain/ai/rewrite-prompt';
import { buildFactGuardReport } from '../../src/domain/editorial/fact-guard';
import { hasSpoilerMarker, isIsolatedSpoiler } from '../../src/domain/editorial/spoiler';
import { evaluateAutoPublishGate } from '../../src/domain/publishing/auto-gate';

/**
 * Phase 88 (live msg 115, read narrowly from D1): IGN cancellation
 * story, excerpt 2,113 chars saying Daryl Dixon gets "a proper
 * ending" — the old excerpt \bending\b test blurred the whole prose,
 * and Negan was written «نگن». The post itself has no plot spoiler.
 */
const EXCERPT_115 =
  'The Walking Dead: Dead City has been canceled by AMC after three seasons, but Negan will return in another new spinoff series. ' +
  'At least in this specific situation, that show is getting a proper ending, which Norman Reedus has promised will be satisfying for fans. ' +
  'Variety also reported that an anime spinoff is in the works, alongside a new show that will follow Gen Z characters.';
const SUMMARY_115 =
  'شبکه AMC خبر از لغو تولید فصل چهارم سریال The Walking Dead: Dead City داده است. با این وجود، شخصیت نگن در پروژه‌های آینده بازخواهد گشت و یک اسپین‌آف جدید با محوریت او در دست تولید قرار دارد. همچنین برنامه‌هایی برای ساخت یک اسپین‌آف انیمه و یک سریال تازه با تمرکز بر شخصیت‌های نسل زد در دستور کار قرار گرفته است.';

const doc = (o: Record<string, unknown> = {}) =>
  JSON.stringify({
    schemaVersion: 1,
    headlineFa: 'توقف تولید سریال The Walking Dead: Dead City و معرفی اسپین‌آف‌های جدید',
    summaryFa: SUMMARY_115,
    verdict: 'AMC همچنان قصد دارد دنیای زامبی‌های خود را با فرمت‌های جدید ادامه دهد.',
    gameName: 'The Walking Dead: Dead City',
    modelClaims: [{ text: 'فکت' }],
    sourceReport: { sourceName: 'IGN Games', excerptText: EXCERPT_115 },
    ...o,
  });

describe('phase88 msg 115', () => {
  it('cancellation + excerpt "ending" renders fully visible, no label', () => {
    const r = renderEditorialPostText(doc());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.envelope.entities.some((e) => e.type === 'spoiler')).toBe(false);
    expect(r.text).not.toContain('اسپویلر');
    expect(hasSpoilerMarker(SUMMARY_115)).toBe(false);
  });

  it('Negan spelling repaired only against the source name', () => {
    expect(repairKnownNameSpellings(SUMMARY_115, EXCERPT_115)).toContain('شخصیت نیگان');
    expect(repairKnownNameSpellings(SUMMARY_115, EXCERPT_115)).not.toContain('نگن ');
    expect(repairKnownNameSpellings('شخصیت نگن آمد', 'another show')).toContain('نگن');
  });

  it('prompt v9: Latin when unsure, one isolated spoiler beat', () => {
    expect(AI_REWRITE_PROMPT_VERSION).toBe('pixel-news-rewrite-v10');
    const system = buildNewsRewriteSystemPrompt();
    expect(system).toContain('عین شکل لاتین منبع بماند');
    expect(system).toContain('لغو سریال، تمام شدن تولید یا فصل آخر اسپویلر');
    expect(system).toContain('spoilerSentence');
  });

  it('only the isolated beat is hidden; whole-summary isolation is unsafe', () => {
    const beat = 'در پایان داستان، شخصیت اصلی کشته می‌شود.';
    const summary = `تریلر تازه منتشر شد و مراحل تازه‌ای را نشان می‌دهد. ${beat} سازندگان از موسیقی تازه هم گفتند.`;
    const r = renderEditorialPostText(doc({ summaryFa: summary, spoilerSentence: beat }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const spoilers = r.envelope.entities.filter((e) => e.type === 'spoiler');
    expect(spoilers).toHaveLength(1);
    expect(r.text.slice(spoilers[0]!.offset, spoilers[0]!.offset + spoilers[0]!.length)).toBe(beat);
    expect(r.text).toContain('⚠️ اسپویلر |');
    expect(isIsolatedSpoiler(summary, summary)).toBe(false);
    expect(isIsolatedSpoiler(summary, 'جمله‌ای که در متن نیست.')).toBe(false);
  });

  it('marked but unisolated rewritten post is held by the gate', () => {
    const claims = ['استودیو تریلر تازه را منتشر کرد.', 'مراحل تازه‌ای برای بازی معرفی شد.'].map(
      (text) => ({ text, evidenceIds: ['src-item-1'] }),
    );
    const gateDoc = (o: Record<string, unknown>) =>
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: 'تریلر تازهٔ بازی و جزئیات مراحل جدید',
        summaryFa:
          'تریلر تازه منتشر شد و مراحل تازه‌ای را نشان می‌دهد. در پایان داستان، شخصیت اصلی کشته می‌شود و راز بزرگ لو می‌رود.',
        verdict: 'موسیقی تازه چقدر به حس بازی کمک می‌کند؟',
        modelClaims: claims.map((c) => ({ ...c, status: 'unverified' })),
        sourceReport: {
          sourceItemId: 'src-item-1',
          sourceName: 'IGN',
          stance: 'mentions',
          excerptText: 'Evidence detail about the trailer and the stages. '.repeat(20),
          truncated: false,
        },
        rewrite: { status: 'rewritten', promptVersion: 'pixel-news-rewrite-v9' },
        factGuard: buildFactGuardReport({
          snapshot: { sourceItemId: 'src-item-1', contentHash: 'a'.repeat(64) },
          evidence: {
            evidenceId: 'src-item-1',
            excerptText: claims.map((c) => c.text).join(' '),
            excerptTruncated: false,
          },
          draftClaims: claims,
          draftHeadlineFa: 'تریلر تازهٔ بازی',
          draftSummaryFa: 'خلاصهٔ آزمون.',
          draftSourceItemId: 'src-item-1',
        }),
        ...o,
      });
    expect(evaluateAutoPublishGate(gateDoc({}))).toMatchObject({
      kind: 'refused',
      reason: 'spoiler_not_isolated',
    });
    expect(
      evaluateAutoPublishGate(
        gateDoc({
          spoilerSentence: 'در پایان داستان، شخصیت اصلی کشته می‌شود و راز بزرگ لو می‌رود.',
        }),
      ),
    ).toMatchObject({ kind: 'eligible_short' });
  });
});
