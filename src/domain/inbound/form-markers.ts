/**
 * Form #4 marker converter (ADR-0073 §3): the deterministic bridge
 * between the Soul rewrite's markup and Telegram entities.
 *
 * The model returns `**…**` bold spans (headline + main figure) and
 * `> …` quote lines (quote + attribution); Phase 86 (ADR-0117) adds
 * the source dialect from `entities-markdown.ts` — `[label](url)`
 * hidden links and `` `code` ``. This module turns them into Telegram
 * entities on the marker-stripped text. Links/code parse before bold,
 * so `**[x](url)**` keeps the link and drops the wrapper, never the
 * reverse; code inside a quote stays plain (the envelope isolates it).
 *
 * Fail-closed by construction:
 * - a `**` pair is converted only when it is single-line, non-empty and
 *   not whitespace-only; any leftover `**` (unbalanced, empty, or
 *   whitespace-only) is STRIPPED, never sent as literal `**`;
 * - quote lines are whole lines starting with `> `; consecutive quote
 *   lines merge into ONE blockquote entity (the newlines between them
 *   are inside the quote); a lone `> ` line with no content contributes
 *   nothing;
 * - bold spans never cross a line boundary, so a bold span inside a
 *   quote line is always strictly contained in that line's blockquote
 *   (the envelope validator's nesting rule is satisfied by
 *   construction);
 * - the input is trusted to be already-normalized text (the formatter
 *   runs this AFTER normalize + digit folding), so offsets are computed
 *   on the final text — no normalization ever shifts them afterwards.
 *
 * Pure: same input, same output.
 */

import type { RichTextEntity } from '../telegram/rich-text-envelope';

export interface FormMarkersResult {
  readonly text: string;
  readonly entities: readonly RichTextEntity[];
}

/** `[label](url)` or `` `code` `` on one line; the URL may carry the
 * Persian normalizer's bidi isolation marks (stripped on parse). */
const LINK_OR_CODE = /\[([^\]\n]+)\]\(([^\s()]+)\)|`([^`\n]+)`/g;
const MARKER_URL = /^(?:(?:https?|tg):\/\/|(?:mailto|tel):)[^\s()]+$/i;

/** True when the text carries any marker (cheap pre-check for the rich decision). */
export function hasFormMarkers(text: string): boolean {
  return (
    /\*\*[^\n*]+\*\*/.test(text) ||
    /^> /m.test(text) ||
    /\[[^\]\n]+\]\([^\s()]+\)|`[^`\n]+`/.test(text)
  );
}

/**
 * Parse form #4 markers into text + entities. Runs in a single
 * left-to-right pass so every entity offset is computed on the output
 * text as it is built — no post-hoc offset repair.
 */
export function parseFormMarkers(text: string): FormMarkersResult {
  const lines = text.split('\n');
  let out = '';
  const inline: RichTextEntity[] = [];
  const quoteRuns: Array<{ start: number; end: number }> = [];
  let currentQuote: { start: number; end: number } | null = null;

  const flushQuote = (): void => {
    if (currentQuote !== null) {
      quoteRuns.push(currentQuote);
      currentQuote = null;
    }
  };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const rawLine = lines[lineIndex] ?? '';
    const isQuote = rawLine.startsWith('> ');
    const content = isQuote ? rawLine.slice(2) : rawLine;

    if (lineIndex > 0) {
      out += '\n';
      // The newline between two quote lines is INSIDE the quote run.
      if (currentQuote !== null && isQuote) {
        currentQuote.end += 1;
      }
    }
    const lineStart = out.length;

    // Bold spans in one plain segment. Text between matches is emitted
    // with any leftover `**` stripped (unbalanced markers never reach
    // the channel as literal text).
    const emitWithBold = (segment: string): void => {
      const pattern = /\*\*([^\n*]+)\*\*/g;
      let cursor = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(segment)) !== null) {
        const inner = match[1] ?? '';
        if (inner.trim().length === 0) {
          continue; // whitespace-only pair: segment strip below
        }
        out += segment.slice(cursor, match.index).replaceAll('**', '');
        const spanStart = out.length;
        out += inner;
        inline.push({ type: 'bold', offset: spanStart, length: inner.length });
        cursor = match.index + match[0].length;
      }
      out += segment.slice(cursor).replaceAll('**', '');
    };
    // Links/code first (ADR-0117); an invalid URL or empty span is not
    // a marker and stays in the plain segment around it.
    const tokens = new RegExp(LINK_OR_CODE.source, 'g');
    let cursor = 0;
    let token: RegExpExecArray | null;
    while ((token = tokens.exec(content)) !== null) {
      const url = (token[2] ?? '').replace(/[\u2066\u2069]/g, '');
      const label = (token[1] ?? '').replaceAll('**', '');
      const code = token[3];
      if (code === undefined && (label.trim().length === 0 || !MARKER_URL.test(url))) {
        continue;
      }
      if (code !== undefined && code.trim().length === 0) {
        continue;
      }
      emitWithBold(content.slice(cursor, token.index));
      const spanStart = out.length;
      if (code !== undefined) {
        out += code;
        if (!isQuote) {
          inline.push({ type: 'code', offset: spanStart, length: code.length });
        }
      } else {
        out += label;
        inline.push({ type: 'text_link', offset: spanStart, length: label.length, url });
      }
      cursor = token.index + token[0].length;
    }
    emitWithBold(content.slice(cursor));
    const lineEnd = out.length;

    if (isQuote && content.length > 0) {
      if (currentQuote === null) {
        currentQuote = { start: lineStart, end: lineEnd };
      } else {
        currentQuote.end = lineEnd;
      }
    } else if (!isQuote) {
      flushQuote();
    }
    // An empty quote line ("> " with no content) neither starts nor
    // breaks a run — it contributes no characters.
  }
  flushQuote();

  const entities: RichTextEntity[] = [
    ...inline,
    ...quoteRuns
      .filter((run) => run.end > run.start)
      .map((run) => ({
        type: 'blockquote' as const,
        offset: run.start,
        length: run.end - run.start,
      })),
  ];
  return { text: out, entities };
}
