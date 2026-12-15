import { describe, expect, it } from 'vitest';
import { formatInboundPost, INBOUND_FOOTER } from '../../src/domain/inbound/persian-format';
import { createRichTextEnvelope } from '../../src/domain/telegram/rich-text-envelope';
import { renderInboundEntitiesToHtml } from '../../src/application/inbound/inbound-pipeline-service';
import { ADMIN_PANEL_STRINGS } from '../../src/admin/panel-strings';

describe('phase90 owner live test', () => {
  it('footer is a real blockquote entity, rich and classic', () => {
    const [part] = formatInboundPost({ text: 'خبر تازه بازی', media: 'none' });
    const footer = part!.entities?.find(
      (e) =>
        e.type === 'blockquote' &&
        part!.text.slice(e.offset, e.offset + e.length) === INBOUND_FOOTER,
    );
    expect(footer).toBeDefined();
    expect(
      createRichTextEnvelope({ kind: 'text', text: part!.text, entities: part!.entities ?? [] }).ok,
    ).toBe(true);
    expect(renderInboundEntitiesToHtml(part!.text, part!.entities ?? [])).toContain(
      `<blockquote>${INBOUND_FOOTER}</blockquote>`,
    );
  });
  it('hidden and bare links render quoted and tappable', () => {
    const [part] = formatInboundPost({
      text: 'متن خبر\n[صفحه بازی](https://store.steampowered.com/app/1)\nhttps://example.com/x',
      media: 'photo',
      markers: true,
    });
    const entities = part!.entities ?? [];
    const link = entities.find((e) => e.type === 'text_link');
    expect(link?.url).toBe('https://store.steampowered.com/app/1');
    const quotes = entities.filter((e) => e.type === 'blockquote');
    expect(
      quotes.some(
        (q) => q.offset <= link!.offset && q.offset + q.length >= link!.offset + link!.length,
      ),
    ).toBe(true);
    expect(
      quotes.some((q) => part!.text.slice(q.offset, q.offset + q.length).includes('example.com')),
    ).toBe(true);
    expect(createRichTextEnvelope({ kind: 'caption', text: part!.text, entities }).ok).toBe(true);
    const html = renderInboundEntitiesToHtml(part!.text, entities) ?? '';
    expect(html).toContain('<blockquote><a href="https://store.steampowered.com/app/1">');
  });
  it('Site button carries no globe', () => {
    expect(ADMIN_PANEL_STRINGS.en.siteButton).toBe('Site');
    expect(ADMIN_PANEL_STRINGS.fa.siteButton).toBe('سایت');
  });
});
