/**
 * Zod-validated AI contracts (Phase 6 — ADR-0041).
 *
 * The blueprint defers schema-heavy validation to Zod "in its own phase";
 * the AI adapter round is that phase. Provider output is parsed with these
 * schemas BEFORE any semantic use:
 * - unknown/unexpected fields are rejected (`.strict()`);
 * - empty or oversized fields are rejected;
 * - malformed/truncated JSON never parses.
 * Cross-checks that need the REQUEST (e.g. evidenceIds ⊆ request evidence)
 * stay in the application service — they are not provider-shape checks.
 */

import { z } from 'zod';

/** Maximum generated claims per draft (bounded output contract). */
export const AI_DRAFT_CLAIMS_MAX = 10;

/** Maximum figures per draft — mirrors EDITORIAL_POST_MAX_FIGURES (the render's cap). */
export const AI_DRAFT_FIGURES_MAX = 8;

/** Maximum evidence ids referenced by one claim. */
export const AI_DRAFT_CLAIM_EVIDENCE_MAX = 8;

/** Shape the model must emit for the news-draft task (versioned).
 * Prompt v4 (ADR-0080 §3.8ii, raw extraction + the four structured
 * fields): the model emits a plain factual headline + summary + claims —
 * NO categoryEmoji, NO trustLabel — PLUS the OPTIONAL figures / quote /
 * verdict / gameName. The bounds mirror the render's defensive readers
 * (label ≤120, value ≤40, quote text ≤600, attribution ≤120, verdict
 * ≤300, gameName ≤120, at most one main figure is enforced by the
 * render): a model answer the schema accepts is one the render can
 * compose. A v2-shaped output (with categoryEmoji/trustLabel) still
 * fails this strict schema as invalid_output. */
export const aiSemanticDraftSchema = z
  .object({
    headlineFa: z.string().min(1).max(200),
    // Phase 92: prompt demands 100-200 Persian words (~1,400 chars);
    // 1,000 rejected compliant raw drafts. Rewrite output stays 1,000.
    summaryFa: z.string().min(1).max(1600),
    claims: z
      .array(
        z
          .object({
            text: z.string().min(1).max(500),
            evidenceIds: z.array(z.string().min(1).max(64)).min(1).max(AI_DRAFT_CLAIM_EVIDENCE_MAX),
          })
          .strict(),
      )
      .max(AI_DRAFT_CLAIMS_MAX),
    figures: z
      .array(
        z
          .object({
            label: z.string().min(1).max(120),
            value: z.string().min(1).max(40),
            significance: z.enum(['headline', 'context']).optional(),
            main: z.boolean().optional(),
          })
          .strict(),
      )
      .max(AI_DRAFT_FIGURES_MAX)
      .optional(),
    quote: z
      .object({
        text: z.string().min(1).max(600),
        attribution: z.string().min(1).max(120).optional(),
      })
      .strict()
      .optional(),
    verdict: z.string().min(1).max(300).optional(),
    gameName: z.string().min(1).max(120).optional(),
  })
  .strict();

export type ParsedAiSemanticDraft = z.infer<typeof aiSemanticDraftSchema>;

/** Stable rejection codes for provider output failures (never raw payloads). */
export type AiOutputRejectCode =
  | 'malformed_json'
  | 'schema_mismatch'
  | 'unknown_evidence_id'
  | 'empty_output'
  | 'insufficient_evidence_declared'
  | 'rich_evidence_under_extracted';

/** Optional keys a model may emit as null instead of omitting. */
const NULLABLE_OPTIONAL_KEYS: Readonly<Record<string, readonly string[]>> = {
  root: ['figures', 'quote', 'verdict', 'gameName'],
  figure: ['significance', 'main'],
  quote: ['attribution'],
};

function dropNullKeys(value: unknown, keys: readonly string[]): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  for (const key of keys) if (record[key] === null) delete record[key];
}

/** Phase 92: extract the ONE JSON object a model wrapped in prose or a
 * fence (Dec 14-15: 29 of 52 8B invalids were malformed_json). First
 * balanced {...} with string awareness; content is never altered, and
 * the strict schema + every guard still judge the result. */
export function extractJsonObjectText(rawText: string): string {
  const trimmed = rawText.trim();
  const fenced = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/i.exec(trimmed);
  const text = fenced?.[1]?.trim() ?? trimmed;
  const start = text.indexOf('{');
  if (start < 0) return text;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}' && (depth -= 1) === 0) return text.slice(start, i + 1);
  }
  return text.slice(start);
}

/** Classify one raw provider completion into a parsed draft or a stable code.
 * Phase 76 zero-neuron normalization, deliberately narrow: ONE surrounding
 * code fence is stripped and null OPTIONAL keys are dropped (absent is what
 * the prompt asked for). Nothing else is repaired here — prose around JSON,
 * unknown fields, null required fields, wrong types and oversized values
 * still reject, so normalization can never invent or coerce content. */
export function parseAiSemanticDraftJson(rawText: string):
  | {
      ok: true;
      draft: ParsedAiSemanticDraft;
    }
  | {
      ok: false;
      code: AiOutputRejectCode;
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
  if (candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)) {
    const record = candidate as Record<string, unknown>;
    dropNullKeys(record, NULLABLE_OPTIONAL_KEYS['root']!);
    if (Array.isArray(record['figures'])) {
      for (const figure of record['figures'])
        dropNullKeys(figure, NULLABLE_OPTIONAL_KEYS['figure']!);
    }
    dropNullKeys(record['quote'], NULLABLE_OPTIONAL_KEYS['quote']!);
  }
  const parsed = aiSemanticDraftSchema.safeParse(candidate);
  if (!parsed.success) {
    return { ok: false, code: 'schema_mismatch' };
  }
  return { ok: true, draft: parsed.data };
}
