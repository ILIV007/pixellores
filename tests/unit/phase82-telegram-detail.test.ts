import { describe, expect, it } from 'vitest';
import { telegramErrorDetail } from '../../src/adapters/telegram/bot-api-client';
import { classifySendOutcome } from '../../src/domain/publishing/send-outcome';
import { buildNewsRewriteUserPrompt } from '../../src/domain/ai/rewrite-prompt';

describe('Phase 82 telegram detail + excerpt prompt', () => {
  it('closed detail codes, raw description never stored', () => {
    expect(telegramErrorDetail('Bad Request: message caption is too long')).toBe(
      'caption_too_long',
    );
    expect(telegramErrorDetail("Bad Request: can't parse entities: x")).toBe('entities_invalid');
    expect(telegramErrorDetail('Bad Request: failed to get HTTP URL content')).toBe(
      'media_url_unfetchable',
    );
    expect(telegramErrorDetail('weird https://example.com/secret-ish 12345')).toBeUndefined();
    const err = Object.assign(new Error('x'), {
      name: 'TelegramApiError',
      code: 'telegram_bad_request',
      detail: 'caption_too_long',
    });
    expect(classifySendOutcome(err)).toMatchObject({
      kind: 'failed_proved',
      hold: true,
      code: 'telegram_bad_request:caption_too_long',
    });
    const hostile = Object.assign(new Error('x'), {
      name: 'TelegramApiError',
      code: 'telegram_bad_request',
      detail: 'https://x y',
    });
    expect(classifySendOutcome(hostile).code).toBe('telegram_bad_request');
  });
  it('excerpt rides the rewrite prompt as truth check', () => {
    const p = buildNewsRewriteUserPrompt({
      headlineFa: 't',
      summaryFa: 's',
      claimTexts: ['c'],
      sourceName: 'IGN',
      excerptText: 'FURIA beat THE ONE 2-0 in the semifinal',
    });
    expect(p).toContain('FURIA beat THE ONE');
    expect(p).toContain('SOURCE_EXCERPT');
  });
});
