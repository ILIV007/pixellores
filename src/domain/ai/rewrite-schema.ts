/**
 * Zod-validated rewrite output contract (ADR-0070 §3).
 *
 * The rewrite output carries NO claims: the service keeps the stored
 * `modelClaims` byte-identical, so claim preservation is structural, not
 * a promise. Provider output is parsed with this schema BEFORE any use:
 * unknown/unexpected fields are rejected (`.strict()`), empty or
 * oversized fields are rejected, malformed/truncated JSON never parses.
 */

import { z } from 'zod';
import { SOUL_CATEGORY_EMOJIS, SOUL_TRUST_LABELS } from './types';
import type { AiRewriteOutput } from './rewrite-prompt';
import { extractJsonObjectText } from './schema';

/** Shape Gemini must emit for the news-rewrite task (versioned v2 —
 * ADR-0086 §3: `verdict` is REQUIRED, one closing takeaway grounded
 * only in the claims; missing = `invalid_output`). */
export const aiRewriteOutputSchema = z
  .object({
    // Phase 87: a complete title is ONE line (200 chars still fits a
    // long game name); a newline headline is a broken shape.
    headlineFa: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[^\r\n]+$/),
    summaryFa: z.string().min(1).max(1000),
    verdict: z.string().min(1).max(300),
    categoryEmoji: z.enum(SOUL_CATEGORY_EMOJIS),
    trustLabel: z.enum(SOUL_TRUST_LABELS),
    // Phase 82 (v7): prompt requires it; optional so a model that omits
    // it is judged by the other guards, not lost to schema alone.
    claimsContradicted: z.boolean().optional(),
    // Phase 88: the ONE summary sentence/beat that is a real plot
    // spoiler, copied verbatim; absent when the post has none.
    spoilerSentence: z.string().min(1).max(500).optional(),
  })
  .strict();

/** Stable rejection codes for rewrite output failures (never raw payloads). */
export type AiRewriteOutputRejectCode = 'malformed_json' | 'schema_mismatch' | 'empty_output';

/** Classify one raw provider completion into a parsed rewrite or a stable code. */
export function parseAiRewriteOutputJson(rawText: string):
  | {
      ok: true;
      rewrite: AiRewriteOutput;
    }
  | {
      ok: false;
      code: AiRewriteOutputRejectCode;
    } {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return { ok: false, code: 'empty_output' };
  }
  let candidate: unknown;
  try {
    candidate = JSON.parse(extractJsonObjectText(trimmed));
  } catch {
    return { ok: false, code: 'malformed_json' };
  }
  const parsed = aiRewriteOutputSchema.safeParse(candidate);
  if (!parsed.success) {
    return { ok: false, code: 'schema_mismatch' };
  }
  return { ok: true, rewrite: parsed.data };
}
