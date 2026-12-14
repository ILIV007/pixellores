import { describe, expect, it } from 'vitest';
import { cleanInboundText } from '../../src/domain/inbound/cleaner';
import { entitiesToMarkdown } from '../../src/domain/inbound/entities-markdown';
import { parseFormMarkers } from '../../src/domain/inbound/form-markers';
import { formatInboundPost } from '../../src/domain/inbound/persian-format';
import { createRichTextEnvelope } from '../../src/domain/telegram/rich-text-envelope';
import { renderInboundEntitiesToHtml } from '../../src/application/inbound/inbound-pipeline-service';

/**
 * Phase 86 (ADR-0117) — a forwarded post arrives clean and intact:
 * hidden links survive entities → markdown → cleaner → formatter,
 * foreign furniture (emoji footer, hashtag wall, source line, discount)
 * does not. Fixtures use the real forwarded shapes, offsets included.
 */

function envelope(text: string, entities: readonly Record<string, unknown>[]) {
  const result = createRichTextEnvelope({ kind: 'caption', text, entities });
  if (!result.ok) {
    throw new Error(`fixture envelope invalid: ${result.reason}`);
  }
  return result.envelope;
}

describe('phase 86 — entities to markdown', () => {
  it('keeps a hidden link URL even when bold wraps the whole line', () => {
    const text = 'تریلر رسمی بازی منتشر شد';
    const { text: markdown, hasMarkers } = entitiesToMarkdown(
      envelope(text, [
        { type: 'bold', offset: 0, length: text.length },
        {
          type: 'text_link',
          offset: text.indexOf('تریلر رسمی'),
          length: 'تریلر رسمی'.length,
          url: 'https://example.com/trailer',
        },
      ]),
    );
    expect(hasMarkers).toBe(true);
    expect(markdown).toContain('[تریلر رسمی](https://example.com/trailer)');
    expect(markdown).not.toContain('**');
  });

  it('marks whole-line quotes and code, drops other styling only', () => {
    const text = 'بهترین تریلر سال\nکد npm i pixel است';
    const { text: markdown } = entitiesToMarkdown(
      envelope(text, [
        { type: 'blockquote', offset: 0, length: 'بهترین تریلر سال'.length },
        { type: 'code', offset: text.indexOf('npm'), length: 'npm i pixel'.length },
        { type: 'italic', offset: text.indexOf('است'), length: 3 },
      ]),
    );
    expect(markdown).toBe('> بهترین تریلر سال\nکد `npm i pixel` است');
  });

  it('round-trips a Persian hidden link through normalization to a text_link entity', () => {
    const parts = formatInboundPost({
      text: 'برای دیدن [تریلر رسمی](https://example.com/trailer?x=1) کلیک کن',
      media: 'photo',
      markers: true,
    });
    expect(parts).toHaveLength(1);
    expect(parts[0]?.text).not.toContain('](');
    expect(parts[0]?.text).toContain('👾 @pixellores');
    const link = parts[0]?.entities?.find((entity) => entity.type === 'text_link');
    expect(link?.url).toBe('https://example.com/trailer?x=1');
    expect(parts[0]?.text.slice(link!.offset, link!.offset + link!.length)).toBe('تریلر رسمی');
  });

  it('a bold wrapper around a link keeps the link; code in a quote stays plain', () => {
    const linked = parseFormMarkers('**[تریلر](https://example.com/t)** آمد');
    expect(linked.entities.map((entity) => entity.type)).toEqual(['text_link']);
    expect(linked.text).toBe('تریلر آمد');
    const quoted = parseFormMarkers('> کد `npm i` است');
    expect(quoted.entities.map((entity) => entity.type)).toEqual(['blockquote']);
    expect(quoted.text).toBe('کد npm i است');
  });

  it('classic HTML renders https as <a> and keeps an http URL visible', () => {
    const https = renderInboundEntitiesToHtml('تریلر آمد', [
      { type: 'text_link', offset: 0, length: 5, url: 'https://example.com/t' },
    ]);
    expect(https).toContain('<a href="https://example.com/t">تریلر</a>');
    const http = renderInboundEntitiesToHtml('تریلر آمد', [
      { type: 'text_link', offset: 0, length: 5, url: 'http://example.com/t' },
    ]);
    expect(http).toContain('(http://example.com/t)');
  });
});

describe('phase 86 — forwarded-post cleaner', () => {
  it('strips foreign footer, hashtag wall, source and discount, keeps the post', () => {
    const cleaned = cleanInboundText(
      [
        '--- forward from @otherchannel ---',
        'تریلر جدید بازی منتشر شد و فروشش به 5 میلیون نسخه رسید via @otherchannel',
        'برای دیدن [تریلر رسمی](https://example.com/trailer) کلیک کن',
        'بازی این هفته رایگان شد',
        '50٪ تخفیف روی نسخهٔ کامل بازی',
        '#بازی #گیمینگ #تریلر #GTA #خبر #پلی‌استیشن',
        'منبع: https://example.com/source',
        '🌀 @otherchannel',
      ].join('\n'),
    );
    expect(cleaned).toContain('تریلر جدید بازی منتشر شد و فروشش به 5 میلیون نسخه رسید');
    expect(cleaned).toContain('[تریلر رسمی](https://example.com/trailer)');
    expect(cleaned).toContain('رایگان');
    expect(cleaned).not.toContain('otherchannel');
    expect(cleaned).not.toContain('#');
    expect(cleaned).not.toContain('منبع');
    expect(cleaned).not.toContain('example.com/source');
    expect(cleaned).not.toContain('تخفیف');
  });

  it('sees through markdown-wrapped footers, invite links and contact lines', () => {
    const cleaned = cleanInboundText(
      [
        'پچ 1.4.2 بازی منتشر شد',
        '**[🌀 @otherchannel](https://t.me/otherchannel)**',
        '> 👾 @otherchannel | کانال بازی',
        'تلگرام: @otherchannel',
        '[عضویت در گروه](https://t.me/+abc123)',
        'https://t.me/otherchannel',
        'جزئیات پچ در https://t.me/otherchannel/123 هست',
      ].join('\n'),
    );
    expect(cleaned).toContain('پچ 1.4.2 بازی منتشر شد');
    expect(cleaned).toContain('https://t.me/otherchannel/123');
    expect(cleaned).not.toContain('🌀');
    expect(cleaned).not.toContain('+abc123');
    expect(cleaned).not.toContain('تلگرام:');
    expect(cleaned.split('\n')).toHaveLength(2);
  });
});
