import { describe, expect, it } from 'vitest';
import { extractJsonObjectText, parseAiSemanticDraftJson } from '../../src/domain/ai/schema';
import { buildNewsRewriteUserPrompt } from '../../src/domain/ai/rewrite-prompt';
import { tehranBudgetDay, utcBudgetDay } from '../../src/shared/time/tehran-day';

/** Phase 92: CF neuron day is UTC; JSON wrappers and the numbers
 * checklist stop blind invalid attempts. Guards unchanged. */
describe('phase 92', () => {
  it('evening UTC calls stay in the UTC neuron bucket', () => {
    const evening = Date.UTC(2026, 11, 14, 21, 30); // Tehran Dec 15 already
    expect(utcBudgetDay(evening)).toBe('2026-12-14');
    expect(tehranBudgetDay(evening)).toBe('2026-12-15');
  });

  it('extracts one balanced object from prose/fences, alters nothing', () => {
    const draft = {
      headlineFa: 'تیتر {بازی}',
      summaryFa: 'م'.repeat(1400), // compliant 200-word raw summary
      claims: [{ text: 'فکت 5', evidenceIds: ['e1'] }],
    };
    const wrapped = 'Here is the draft:\n```json\n' + JSON.stringify(draft) + '\n```\ndone';
    expect(parseAiSemanticDraftJson(wrapped).ok).toBe(true);
    expect(parseAiSemanticDraftJson('prose ' + JSON.stringify(draft) + ' tail').ok).toBe(true);
    expect(extractJsonObjectText('{"a":"} \\" {"} x')).toBe('{"a":"} \\" {"}');
    // Unknown fields and truncation still reject.
    expect(parseAiSemanticDraftJson(JSON.stringify({ ...draft, extra: 1 })).ok).toBe(false);
    expect(parseAiSemanticDraftJson('{"headlineFa":"x"').ok).toBe(false);
  });

  it('rewrite prompt names every required claim number once', () => {
    const prompt = buildNewsRewriteUserPrompt({
      headlineFa: 'تیتر',
      summaryFa: 'خلاصه',
      claimTexts: ['حجم 63 گیگ روی PS5', 'قیمت 3.79 و حجم 63'],
      sourceName: 'IGN',
    });
    expect(prompt).toContain('عددهای الزامی');
    expect(prompt).toContain('63، 5، 3.79');
  });
});
