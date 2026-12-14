/**
 * Phase 86 (ADR-0117) — Telegram entities → the inbound markdown dialect.
 *
 * The pipeline's middle is text (clean → classify → Soul rewrite →
 * preservation), so source formatting must travel as text or be lost:
 * a `text_link`'s hidden URL above all. This turns a VALIDATED envelope
 * into the dialect `form-markers.ts` parses back into entities after
 * normalization: `[label](url)`, `**bold**`, `` `code` ``, `> quote`.
 *
 * Bounded on purpose (AI-admin's `reconstructMarkdownFromEntities` in
 * spirit, not wholesale): inline entities are picked non-overlapping by
 * value (link > code > bold, so a bold wrapper never eats a hidden URL),
 * quotes only when they cover whole lines, everything else (italic,
 * spoiler, mentions, hashtags, custom emoji, …) keeps its text and
 * drops the styling. Pure: same input, same output.
 */

import type { RichTextEntity, RichTextEnvelope } from '../telegram/rich-text-envelope';

export interface EntitiesMarkdownResult {
  readonly text: string;
  /** True when any marker was emitted (the formatter must parse them). */
  readonly hasMarkers: boolean;
}

const INLINE_PRIORITY: Readonly<Record<string, number>> = { text_link: 0, code: 1, bold: 2 };

/** Render one inline entity, or null when the dialect cannot carry it. */
function renderInline(text: string, entity: RichTextEntity): string | null {
  const inner = text.slice(entity.offset, entity.offset + entity.length);
  if (inner.trim().length === 0) {
    return null;
  }
  if (entity.type === 'text_link') {
    if (entity.url === undefined || /[[\]]/.test(inner)) {
      return null;
    }
    // Parentheses/spaces in the URL would break the `(url)` boundary;
    // percent-encoding them keeps the same target.
    const url = entity.url.replaceAll('(', '%28').replaceAll(')', '%29').replaceAll(' ', '%20');
    return `[${inner.replace(/\s*\n\s*/g, ' ')}](${url})`;
  }
  if (inner.includes('\n')) {
    return null; // bold/code markers are single-line in this dialect
  }
  if (entity.type === 'code') {
    return inner.includes('`') ? null : `\`${inner}\``;
  }
  return inner.includes('*') ? null : `**${inner}**`;
}

export function entitiesToMarkdown(envelope: RichTextEnvelope): EntitiesMarkdownResult {
  const { text, entities } = envelope;

  // Inline: greedy by value, never overlapping an already-picked span.
  const picked: { start: number; end: number; rendered: string }[] = [];
  const candidates = entities
    .filter((entity) => entity.type in INLINE_PRIORITY)
    .sort(
      (a, b) =>
        (INLINE_PRIORITY[a.type] ?? 9) - (INLINE_PRIORITY[b.type] ?? 9) || a.offset - b.offset,
    );
  for (const entity of candidates) {
    const start = entity.offset;
    const end = entity.offset + entity.length;
    if (picked.some((span) => start < span.end && end > span.start)) {
      continue;
    }
    const rendered = renderInline(text, entity);
    if (rendered !== null) {
      picked.push({ start, end, rendered });
    }
  }

  // Quotes: whole lines only — a mid-line quote keeps its text plain
  // rather than inventing line breaks the owner never sent.
  const quoteLineStarts = new Set<number>();
  for (const entity of entities) {
    if (entity.type !== 'blockquote' && entity.type !== 'expandable_blockquote') {
      continue;
    }
    const start = entity.offset;
    const end = entity.offset + entity.length;
    if ((start > 0 && text[start - 1] !== '\n') || (end < text.length && text[end] !== '\n')) {
      continue;
    }
    quoteLineStarts.add(start);
    for (let index = start; index < end; index += 1) {
      if (text[index] === '\n' && index + 1 < end) {
        quoteLineStarts.add(index + 1);
      }
    }
  }

  const inlineByStart = new Map(picked.map((span) => [span.start, span]));
  let out = '';
  for (let index = 0; index < text.length;) {
    if (quoteLineStarts.has(index)) {
      out += '> ';
    }
    const span = inlineByStart.get(index);
    if (span !== undefined) {
      out += span.rendered;
      index = span.end;
      continue;
    }
    out += text[index];
    index += 1;
  }
  return { text: out, hasMarkers: picked.length > 0 || quoteLineStarts.size > 0 };
}
