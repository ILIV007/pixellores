import { describe, expect, it } from 'vitest';
import {
  countSummarySentences,
  countSummaryWords,
  evaluateAutoPublishGate,
} from '../../src/domain/publishing/auto-gate';
import {
  buildFactGuardReport,
  FACT_GUARD_LIMITATIONS,
  FACT_GUARD_VERSION,
} from '../../src/domain/editorial/fact-guard';

/**
 * The AUTO-publish candidate gate (plan slice 3, `ag2`) — the PURE verdict
 * matrix over a stored editorial draft's OWN data. The gate decides whether
 * a ready draft may ride AUTOMATED publishing (the final AUTO stage's
 * per-candidate decision) from MEASURABLE data only, never prose:
 *
 *  - the stored document re-read through the SAME strict reader discipline
 *    the send path uses (a stored shape the renderer refuses can never be
 *    AUTO-approved — a doomed publication is never created quietly);
 *  - the fact-guard report MUST be present, well-formed, version-supported
 *    and evaluated over a CONSISTENT snapshot identity (its absence is the
 *    fail-closed refusal — no measurable basis, never a pass);
 *  - the report must be TOTAL over the document's own model claims;
 *  - ANY non-benign finding (reviewRequired=true) on ANY claim ⇒ the human
 *    review path (the machine never publishes a claim it cannot ground);
 *  - the TOPIC (ADR-0086 §7): a discount/deal/off-topic draft is a POLICY
 *    rejection (`off_topic_discount`), decided BEFORE any substance
 *    counting — a toaster with 3 grounded claims is still a toaster;
 *  - the SUBSTANCE (ADR-0086 §2): at least 3 DISTINCT claims (three
 *    copies of one fact are ONE fact), and a summary of at least 2
 *    sentences and 100 words — a one-liner body is a thin draft,
 *    whatever its claim count;
 *  - the VERDICT (ADR-0086 §3): the document must carry a `verdict`
 *    (model- or Soul-authored) — absent ⇒ human review;
 *  - zero findings on every claim ⇒ eligible_auto with the report's own
 *    limitation labels carried verbatim (the honesty is IN the verdict —
 *    "do not equate references alone with semantic proof").
 *
 * The gate NEVER reads the database, calls a provider, publishes anything
 * or mints an approval: it is a TOTAL pure function over the stored bytes.
 */

/**
 * An ag2-eligible summary: 5 sentences, 113 words (≥2 sentences, ≥100
 * words), no discount/deal language. The word count is pinned by the
 * `countSummaryWords` test below, so a drift here fails loud.
 */
const LONG_SUMMARY =
  'این خبر از دنیای بازی‌ها می‌آید و چند نکتهٔ تازه دارد که برای بازیکنان اهمیت دارد. ' +
  'نخست اینکه استودیوی سازنده تاریخ انتشار را تأیید کرده و جزئیات تازه‌ای از گیم‌پلی را نشان داده است که پیش‌تر دیده نشده بود. ' +
  'دوم اینکه نسخهٔ تازه شامل مراحل تازه و شخصیت‌های تازه است و سازندگان می‌گویند تجربهٔ بازی روان‌تر و کامل‌تر شده است. ' +
  'سوم اینکه منتقدان نخستین برداشت‌های خود را منتشر کرده‌اند و بیشتر آن‌ها از طراحی جهان بازی و موسیقی متن آن تعریف کرده‌اند. ' +
  'در پایان باید گفت که این خبر نشان می‌دهد استودیو به بازخورد بازیکنان گوش داده و نسخهٔ تازه را با دقت بیشتری ساخته است و بازیکنان می‌توانند منتظر تجربه‌ای بهتر باشند.';

/** The mapper-shaped document (schemaVersion 1, unverified claims). */
function docWithClaims(
  claims: readonly { text: string; evidenceIds: readonly string[] }[],
  factGuard: unknown = undefined,
  overrides: Record<string, unknown> = {},
): string {
  const document: Record<string, unknown> = {
    schemaVersion: 1,
    headlineFa: 'تیتر آزمون گیت',
    summaryFa: LONG_SUMMARY,
    verdict: 'برداشت پایانی آزمون: خبر ارزش دنبال‌کردن دارد.',
    modelClaims: claims.map((claim) => ({
      text: claim.text,
      evidenceIds: [...claim.evidenceIds],
      claimType: 'source_report',
      status: 'unverified',
    })),
    // Phase 76: stored evidence at the shared floor, carrying the
    // verbatim quote the short-news fixture below relies on.
    sourceReport: {
      sourceItemId: 'src-item-1',
      sourceName: 'Fixture',
      stance: 'mentions',
      excerptText:
        'DCU report. داوید کورنزوت گفت: «من هنوز سوپرمن هستم و منتظر ادامهٔ مسیرم.» ' +
        'Evidence detail about the release, the studio plan and the people involved. '.repeat(14),
      truncated: false,
    },
    ...(factGuard !== undefined ? { factGuard } : {}),
    ...overrides,
  };
  return JSON.stringify(document);
}

/** A clean report (zero findings, zero review) for the given claim count.
 *  The identity gate binds evidenceId === snapshot.sourceItemId ===
 *  draftSourceItemId — the ONE snapshot every side must name. */
const FIXTURE_ITEM_ID = 'src-item-1';

function cleanReport(claimCount: number): unknown {
  const draftClaims = Array.from({ length: claimCount }, (_unused, index) => ({
    text: `ادعای آزمون ${index} بر پایهٔ شواهد ثبت‌شده ارائه شد.`,
    evidenceIds: [FIXTURE_ITEM_ID],
  }));
  return buildFactGuardReport({
    snapshot: { sourceItemId: FIXTURE_ITEM_ID, contentHash: 'a'.repeat(64) },
    evidence: {
      evidenceId: FIXTURE_ITEM_ID,
      excerptText: draftClaims.map((claim) => claim.text).join(' '),
      excerptTruncated: false,
    },
    draftClaims,
    draftHeadlineFa: 'تیتر آزمون گیت',
    draftSummaryFa: 'خلاصهٔ آزمون گیت.',
    draftSourceItemId: FIXTURE_ITEM_ID,
  });
}

/** A report with ONE review-required finding on the given claim index. */
function reportWithNumberFinding(claimCount: number, targetIndex: number): unknown {
  const draftClaims = Array.from({ length: claimCount }, (_unused, index) => ({
    text: `ادعای آزمون ${index} بر پایهٔ شواهد ثبت‌شده ارائه شد.`,
    evidenceIds: [FIXTURE_ITEM_ID],
  }));
  draftClaims[targetIndex] = {
    ...draftClaims[targetIndex],
    text: `ادعای آزمون ${targetIndex} دقیقا ۱۲۰ هزار کاربر دارد.`,
    evidenceIds: [FIXTURE_ITEM_ID],
  };
  // The target claim's number is NOT in the excerpt (the excerpt keeps the
  // grounded versions) — the numbers lens must flag it review-required.
  const grounded = draftClaims
    .filter((_claim, index) => index !== targetIndex)
    .map((claim) => claim.text)
    .join(' ');
  const excerptText = grounded.length > 0 ? grounded : 'متن شاهد بدون هیچ عددی.';
  return buildFactGuardReport({
    snapshot: { sourceItemId: FIXTURE_ITEM_ID, contentHash: 'a'.repeat(64) },
    evidence: { evidenceId: FIXTURE_ITEM_ID, excerptText, excerptTruncated: false },
    draftClaims,
    draftHeadlineFa: 'تیتر آزمون گیت',
    draftSummaryFa: 'خلاصهٔ آزمون گیت.',
    draftSourceItemId: FIXTURE_ITEM_ID,
  });
}

const GROUNDED_CLAIM_A: { readonly text: string; readonly evidenceIds: readonly string[] } = {
  text: 'ادعای آزمون بر پایهٔ شواهد ثبت‌شده ارائه شد.',
  evidenceIds: ['ev-0'],
};
const ONE_GROUNDED_CLAIM: readonly {
  readonly text: string;
  readonly evidenceIds: readonly string[];
}[] = [GROUNDED_CLAIM_A];

describe('auto-gate ag2 — the fail-closed refusal family', () => {
  it('refuses report_absent when the factGuard key was never written (flag-off shape)', () => {
    const verdict = evaluateAutoPublishGate(docWithClaims(ONE_GROUNDED_CLAIM));
    expect(verdict.kind).toBe('refused');
    if (verdict.kind === 'refused') {
      expect(verdict.reason).toBe('report_absent');
    }
  });

  it('refuses report_malformed when the stored report is not a well-formed v1 report', () => {
    // A v1-CLAIMING payload that violates the v1 shape (missing every
    // required field) — not a version drift, a malformed report.
    const verdict = evaluateAutoPublishGate(
      docWithClaims(ONE_GROUNDED_CLAIM, { factGuardVersion: 1 }),
    );
    expect(verdict.kind).toBe('refused');
    if (verdict.kind === 'refused') {
      expect(verdict.reason).toBe('report_malformed');
    }
  });

  it('refuses report_version_unsupported on a non-v1 factGuardVersion', () => {
    const report = cleanReport(1) as { factGuardVersion: number };
    const verdict = evaluateAutoPublishGate(
      docWithClaims(ONE_GROUNDED_CLAIM, { ...report, factGuardVersion: 99 }),
    );
    expect(verdict.kind).toBe('refused');
    if (verdict.kind === 'refused') {
      expect(verdict.reason).toBe('report_version_unsupported');
    }
  });

  it('refuses snapshot_identity_invalid when the evaluation could not bind the snapshot', () => {
    const report = cleanReport(1) as { evaluationStatus: string };
    const verdict = evaluateAutoPublishGate(
      docWithClaims(ONE_GROUNDED_CLAIM, {
        ...report,
        evaluationStatus: 'invalid_snapshot_identity',
      }),
    );
    expect(verdict.kind).toBe('refused');
    if (verdict.kind === 'refused') {
      expect(verdict.reason).toBe('snapshot_identity_invalid');
    }
  });

  it('refuses no_claims on a schema-valid document with zero model claims', () => {
    const report = cleanReport(0);
    const verdict = evaluateAutoPublishGate(docWithClaims([], report, { modelClaims: [] }));
    expect(verdict.kind).toBe('refused');
    if (verdict.kind === 'refused') {
      expect(verdict.reason).toBe('no_claims');
    }
  });

  it('refuses report_claims_incomplete when the report does not cover every claim index', () => {
    // 2 stored claims, the report only evaluated claim 0.
    const twoClaims = [
      GROUNDED_CLAIM_A,
      { text: 'تاریخ عرضهٔ بازی برای پاییز تأیید شد.', evidenceIds: ['ev-1'] },
    ];
    const verdict = evaluateAutoPublishGate(docWithClaims(twoClaims, cleanReport(1)));
    expect(verdict.kind).toBe('refused');
    if (verdict.kind === 'refused') {
      expect(verdict.reason).toBe('report_claims_incomplete');
    }
  });

  it('refuses document_unreadable on unparseable stored bytes', () => {
    const verdict = evaluateAutoPublishGate('not-json-at-all{{{');
    expect(verdict.kind).toBe('refused');
    if (verdict.kind === 'refused') {
      expect(verdict.reason).toBe('document_unreadable');
    }
  });

  it('does NOT refuse on a non-unverified claim status anymore (ADR-0071): the render accepts the claim on its text alone, and the fact-guard report decides', () => {
    // ADR-0071 (owner order 2026-11-22): the claim `status` is no longer
    // a render contract — the unverified line is gone from posts and the
    // internal gate is the fact-guard report, not the status field. With
    // a clean report over the same claims, the gate reaches eligible_auto.
    // ADR-0079 §3.7a: the document needs 3 claims now (the substance
    // minimum) — one thin claim no longer reaches eligible_auto.
    const document: Record<string, unknown> = {
      schemaVersion: 1,
      headlineFa: 'تیتر آزمون گیت',
      summaryFa: LONG_SUMMARY,
      verdict: 'برداشت پایانی آزمون: خبر ارزش دنبال‌کردن دارد.',
      modelClaims: [
        {
          text: 'ادعای آزمون 0 بر پایهٔ شواهد ثبت‌شده ارائه شد.',
          evidenceIds: ['ev-0'],
          claimType: 'source_report',
          status: 'confirmed',
        },
        {
          text: 'ادعای آزمون 1 بر پایهٔ شواهد ثبت‌شده ارائه شد.',
          evidenceIds: ['ev-1'],
          claimType: 'source_report',
          status: 'unverified',
        },
        {
          text: 'ادعای آزمون 2 بر پایهٔ شواهد ثبت‌شده ارائه شد.',
          evidenceIds: ['ev-2'],
          claimType: 'source_report',
          status: 'unverified',
        },
      ],
      sourceReport: { excerptText: 'Evidence detail about the release. '.repeat(30) },
      factGuard: cleanReport(3),
    };
    const verdict = evaluateAutoPublishGate(JSON.stringify(document));
    expect(verdict.kind).toBe('eligible_auto');
  });

  it('refuses composition_not_sendable when the strict composition exceeds the send caps', () => {
    const document: Record<string, unknown> = {
      schemaVersion: 1,
      headlineFa: 'ت'.repeat(5000),
      summaryFa: 'خلاصهٔ آزمون گیت.',
      modelClaims: [
        {
          text: 'ادعای آزمون.',
          evidenceIds: ['ev-0'],
          claimType: 'source_report',
          status: 'unverified',
        },
      ],
      factGuard: cleanReport(1),
    };
    const verdict = evaluateAutoPublishGate(JSON.stringify(document));
    expect(verdict.kind).toBe('refused');
    if (verdict.kind === 'refused') {
      expect(verdict.reason).toBe('composition_not_sendable');
    }
  });
});

describe('auto-gate ag2 — the measurable review family', () => {
  it('requires_review with the per-claim finding codes when ANY claim is ungrounded', () => {
    const verdict = evaluateAutoPublishGate(
      docWithClaims(ONE_GROUNDED_CLAIM, reportWithNumberFinding(1, 0)),
    );
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.claims).toHaveLength(1);
      expect(verdict.claims[0]?.claimIndex).toBe(0);
      expect(verdict.claims[0]?.findings).toContain('number_not_observed_in_evidence');
    }
  });

  it('requires_review isolates the offending claim and never flags the grounded ones', () => {
    const twoClaims = [
      GROUNDED_CLAIM_A,
      { text: 'تاریخ عرضهٔ بازی برای پاییز تأیید شد.', evidenceIds: ['ev-1'] },
    ];
    const verdict = evaluateAutoPublishGate(
      docWithClaims(twoClaims, reportWithNumberFinding(2, 1)),
    );
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.claims).toHaveLength(1);
      expect(verdict.claims[0]?.claimIndex).toBe(1);
    }
  });

  it('the verdict carries the report limitation labels verbatim (no semantic-proof claim)', () => {
    const verdict = evaluateAutoPublishGate(
      docWithClaims(ONE_GROUNDED_CLAIM, reportWithNumberFinding(1, 0)),
    );
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.limitationLabels).toEqual(FACT_GUARD_LIMITATIONS);
    }
  });
});

describe('auto-gate ag2 — the eligible family', () => {
  it('eligible_auto on a fully grounded document with a clean TOTAL report', () => {
    // ADR-0079 §3.7a: the substance minimum is 3 claims — the eligible
    // document carries three grounded claims, not one.
    const threeClaims = [
      GROUNDED_CLAIM_A,
      { text: 'تاریخ عرضهٔ بازی برای پاییز تأیید شد.', evidenceIds: ['ev-1'] },
      { text: 'نسخهٔ رایانه هم‌زمان با کنسول می‌آید.', evidenceIds: ['ev-2'] },
    ];
    const verdict = evaluateAutoPublishGate(docWithClaims(threeClaims, cleanReport(3)));
    expect(verdict.kind).toBe('eligible_auto');
    if (verdict.kind === 'eligible_auto') {
      expect(verdict.claimCount).toBe(3);
      expect(verdict.factGuardVersion).toBe(FACT_GUARD_VERSION);
      expect(verdict.limitationLabels).toEqual(FACT_GUARD_LIMITATIONS);
    }
  });

  it('eligible_auto over multiple fully grounded claims', () => {
    const threeClaims = [
      GROUNDED_CLAIM_A,
      { text: 'تاریخ عرضهٔ بازی برای پاییز تأیید شد.', evidenceIds: ['ev-1'] },
      { text: 'نسخهٔ رایانه هم‌زمان با کنسول می‌آید.', evidenceIds: ['ev-2'] },
    ];
    const verdict = evaluateAutoPublishGate(docWithClaims(threeClaims, cleanReport(3)));
    expect(verdict.kind).toBe('eligible_auto');
    if (verdict.kind === 'eligible_auto') {
      expect(verdict.claimCount).toBe(3);
    }
  });

  it('TOTAL and JSON-equal deterministic: the same bytes always yield the same verdict', () => {
    const bytes = docWithClaims(ONE_GROUNDED_CLAIM, cleanReport(1));
    const first = evaluateAutoPublishGate(bytes);
    const second = evaluateAutoPublishGate(bytes);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });
});

describe('auto-gate ag2 — the substance minimum (ADR-0079 §3.7a)', () => {
  it('a 1-claim draft with a clean report goes to human review (insufficient_claims), never auto-publish', () => {
    const verdict = evaluateAutoPublishGate(docWithClaims(ONE_GROUNDED_CLAIM, cleanReport(1)));
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.reason).toBe('insufficient_claims');
      expect(verdict.claims).toHaveLength(1);
      expect(verdict.claims[0]).toEqual({ claimIndex: 0, findings: [] });
      expect(verdict.limitationLabels).toEqual(FACT_GUARD_LIMITATIONS);
    }
  });

  it('a 2-claim draft with a clean report goes to human review too', () => {
    const twoClaims = [
      GROUNDED_CLAIM_A,
      { text: 'تاریخ عرضهٔ بازی برای پاییز تأیید شد.', evidenceIds: ['ev-1'] },
    ];
    const verdict = evaluateAutoPublishGate(docWithClaims(twoClaims, cleanReport(2)));
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.reason).toBe('insufficient_claims');
    }
  });

  it('a 3-claim draft passes the substance rule (other rules unchanged)', () => {
    const threeClaims = [
      GROUNDED_CLAIM_A,
      { text: 'تاریخ عرضهٔ بازی برای پاییز تأیید شد.', evidenceIds: ['ev-1'] },
      { text: 'نسخهٔ رایانه هم‌زمان با کنسول می‌آید.', evidenceIds: ['ev-2'] },
    ];
    const verdict = evaluateAutoPublishGate(docWithClaims(threeClaims, cleanReport(3)));
    expect(verdict.kind).toBe('eligible_auto');
  });

  it('the substance rule sits AFTER the report basis, the totality, the grounding and the topic: a thin draft without a report is still refused (report_absent), not reviewed', () => {
    const verdict = evaluateAutoPublishGate(docWithClaims(ONE_GROUNDED_CLAIM));
    expect(verdict.kind).toBe('refused');
    if (verdict.kind === 'refused') {
      expect(verdict.reason).toBe('report_absent');
    }
  });

  it('the substance rule sits AFTER the grounding: a thin draft with an ungrounded claim still reports its finding first', () => {
    const verdict = evaluateAutoPublishGate(
      docWithClaims(ONE_GROUNDED_CLAIM, reportWithNumberFinding(1, 0)),
    );
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.reason).toBe('fact_guard_findings');
    }
  });
});

describe('auto-gate ag2 — the substance depth, the verdict, the topic (ADR-0086)', () => {
  const THREE_DISTINCT_CLAIMS = [
    GROUNDED_CLAIM_A,
    { text: 'تاریخ عرضهٔ بازی برای پاییز تأیید شد.', evidenceIds: ['ev-1'] },
    { text: 'نسخهٔ رایانه هم‌زمان با کنسول می‌آید.', evidenceIds: ['ev-2'] },
  ];

  it('the summary floor pins the fixture: LONG_SUMMARY is 5 sentences and 113 words', () => {
    expect(countSummarySentences(LONG_SUMMARY)).toBe(5);
    expect(countSummaryWords(LONG_SUMMARY)).toBe(113);
  });

  it('a 3.79 decimal never splits a sentence: one terminator + a decimal is one sentence', () => {
    expect(countSummarySentences('فروش 3.79 میلیارد دلار بود و رکورد تازه‌ای ثبت شد')).toBe(1);
    expect(countSummarySentences('فروش 3.79 میلیارد دلار بود. رکورد تازه‌ای ثبت شد.')).toBe(2);
  });

  it('a 3-claim grounded draft with a one-sentence body goes to human review (insufficient_summary) — msg 31 passed the count with one sentence', () => {
    const verdict = evaluateAutoPublishGate(
      docWithClaims(THREE_DISTINCT_CLAIMS, cleanReport(3), {
        summaryFa: 'خلاصهٔ تک‌جمله‌ای آزمون گیت.',
      }),
    );
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.reason).toBe('insufficient_summary');
    }
  });

  it('a 3-claim grounded draft with 2 sentences but under 100 words goes to human review too', () => {
    const verdict = evaluateAutoPublishGate(
      docWithClaims(THREE_DISTINCT_CLAIMS, cleanReport(3), {
        summaryFa: 'جملهٔ نخست آزمون گیت. جملهٔ دوم آزمون گیت.',
      }),
    );
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.reason).toBe('insufficient_summary');
    }
  });

  it('three copies of ONE fact are ONE fact: a 3×-duplicated claim goes to human review (insufficient_claims)', () => {
    const threeCopies = [GROUNDED_CLAIM_A, GROUNDED_CLAIM_A, GROUNDED_CLAIM_A];
    const verdict = evaluateAutoPublishGate(docWithClaims(threeCopies, cleanReport(3)));
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.reason).toBe('insufficient_claims');
    }
  });

  it('a verdict-less draft with full substance goes to human review (missing_verdict), never to Gemini', () => {
    // JSON.stringify drops the undefined-valued key, so the stored
    // document honestly carries NO verdict at all.
    const verdict = evaluateAutoPublishGate(
      docWithClaims(THREE_DISTINCT_CLAIMS, cleanReport(3), { verdict: undefined }),
    );
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.reason).toBe('missing_verdict');
    }
  });

  it('a toaster-shape draft is a POLICY rejection (off_topic_discount) — decided BEFORE the substance count', () => {
    const toasterClaims = [
      { text: 'توستر تازه با ۵۰ درصد تخفیف عرضه شد.', evidenceIds: ['ev-0'] },
      { text: 'قیمت توستر از ۸۰ دلار به ۴۰ دلار رسید.', evidenceIds: ['ev-1'] },
      { text: 'فروش توستر در حراج آخر هفته آغاز شد.', evidenceIds: ['ev-2'] },
    ];
    const verdict = evaluateAutoPublishGate(
      docWithClaims(toasterClaims, cleanReport(3), {
        headlineFa: 'توستر تازه با ۵۰٪ تخفیف',
      }),
    );
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.reason).toBe('off_topic_discount');
    }
  });

  it('a free game is NOT off-topic: «رایگان» never trips the filter, and the draft stays eligible', () => {
    const freeGameClaims = [
      { text: 'بازی تازه از امروز رایگان شد.', evidenceIds: ['ev-0'] },
      { text: 'نسخهٔ رایگان شامل همهٔ مراحل است.', evidenceIds: ['ev-1'] },
      { text: 'سازنده می‌گوید بازی برای همیشه رایگان می‌ماند.', evidenceIds: ['ev-2'] },
    ];
    const verdict = evaluateAutoPublishGate(
      docWithClaims(freeGameClaims, cleanReport(3), {
        headlineFa: 'بازی تازه رایگان شد',
      }),
    );
    expect(verdict.kind).toBe('eligible_auto');
  });

  it('the topic check sits BEFORE the substance count: a thin off-topic draft reports off_topic_discount, not insufficient_claims', () => {
    const verdict = evaluateAutoPublishGate(
      docWithClaims(ONE_GROUNDED_CLAIM, cleanReport(1), {
        headlineFa: 'توستر تازه با ۵۰٪ تخفیف',
        summaryFa: 'خلاصهٔ تک‌جمله‌ای.',
      }),
    );
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.reason).toBe('off_topic_discount');
    }
  });
});

describe('auto-gate ag2 — SHORT NEWS (ADR-0092 §2)', () => {
  /**
   * A short-news summary: 2 sentences, ~29 words (≥1 sentence, ≥15
   * words, <100 words). Real news, too thin for the 100-word main
   * bar — the Dec 6 live case (3 drafts refused for
   * insufficient_summary on ~100-char excerpts). The word count is
   * pinned so a drift here fails loud.
   */
  const SHORT_SUMMARY =
    'بازی تازهٔ استودیوی مستقل برای پلی‌استیشن ۵ و ایکس‌باکس معرفی شد و قرار است به‌زودی منتشر شود. ' +
    'سازندگان می‌گویند این بازی تجربه‌ای کوتاه و تازه برای بازیکنان خواهد بود.';

  it('the short-summary fixture pins: 2 sentences, 29 words', () => {
    expect(countSummarySentences(SHORT_SUMMARY)).toBe(2);
    expect(countSummaryWords(SHORT_SUMMARY)).toBe(29);
  });

  it('Phase 65 order 5: a 1-claim grounded draft with a real brief is NOT short news anymore — one vague fact with no quote is an announcement, not a brief (the Dec 6 Corenswet case)', () => {
    const verdict = evaluateAutoPublishGate(
      docWithClaims(ONE_GROUNDED_CLAIM, cleanReport(1), { summaryFa: SHORT_SUMMARY }),
    );
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.reason).toBe('insufficient_claims');
    }
  });

  it('a 2-distinct-claim grounded draft with a real brief is eligible_short', () => {
    const twoClaims = [
      GROUNDED_CLAIM_A,
      { text: 'تاریخ عرضهٔ بازی برای پاییز تأیید شد.', evidenceIds: ['ev-1'] },
    ];
    const verdict = evaluateAutoPublishGate(
      docWithClaims(twoClaims, cleanReport(2), { summaryFa: SHORT_SUMMARY }),
    );
    expect(verdict.kind).toBe('eligible_short');
    if (verdict.kind === 'eligible_short') {
      expect(verdict.claimCount).toBe(2);
    }
  });

  it('a 3-claim grounded draft with a brief body is eligible_short, not insufficient_summary', () => {
    const threeClaims = [
      GROUNDED_CLAIM_A,
      { text: 'تاریخ عرضهٔ بازی برای پاییز تأیید شد.', evidenceIds: ['ev-1'] },
      { text: 'نسخهٔ رایانه هم‌زمان با کنسول می‌آید.', evidenceIds: ['ev-2'] },
    ];
    const verdict = evaluateAutoPublishGate(
      docWithClaims(threeClaims, cleanReport(3), { summaryFa: SHORT_SUMMARY }),
    );
    expect(verdict.kind).toBe('eligible_short');
  });

  it('a fragment is NOT short news: a 3-claim draft with a <15-word body still goes to human review (insufficient_summary)', () => {
    const threeClaims = [
      GROUNDED_CLAIM_A,
      { text: 'تاریخ عرضهٔ بازی برای پاییز تأیید شد.', evidenceIds: ['ev-1'] },
      { text: 'نسخهٔ رایانه هم‌زمان با کنسول می‌آید.', evidenceIds: ['ev-2'] },
    ];
    const verdict = evaluateAutoPublishGate(
      docWithClaims(threeClaims, cleanReport(3), {
        summaryFa: 'خلاصهٔ تک‌جمله‌ای آزمون گیت.',
      }),
    );
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.reason).toBe('insufficient_summary');
    }
  });

  it('a long body is NOT short news: a 1-claim draft with a 113-word body stays insufficient_claims', () => {
    // The default LONG_SUMMARY (113 words) with 1 claim: a thin main
    // post with a padded body, not a brief.
    const verdict = evaluateAutoPublishGate(docWithClaims(ONE_GROUNDED_CLAIM, cleanReport(1)));
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.reason).toBe('insufficient_claims');
    }
  });

  it('short news is never off-topic: a discount brief is still a POLICY rejection', () => {
    const verdict = evaluateAutoPublishGate(
      docWithClaims(ONE_GROUNDED_CLAIM, cleanReport(1), {
        headlineFa: 'توستر تازه با ۵۰٪ تخفیف',
        summaryFa: SHORT_SUMMARY,
      }),
    );
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.reason).toBe('off_topic_discount');
    }
  });

  it('short news needs NO verdict: a 2-claim brief without one is still eligible_short', () => {
    const twoClaims = [
      GROUNDED_CLAIM_A,
      { text: 'تاریخ عرضهٔ بازی برای پاییز تأیید شد.', evidenceIds: ['ev-1'] },
    ];
    const verdict = evaluateAutoPublishGate(
      docWithClaims(twoClaims, cleanReport(2), {
        summaryFa: SHORT_SUMMARY,
        verdict: undefined,
      }),
    );
    expect(verdict.kind).toBe('eligible_short');
  });
});

describe('auto-gate ag2 — SHORT NEWS substance bar (Phase 65 order 5)', () => {
  /**
   * The Dec 6 ~23:18 live case, verbatim: the David Corenswet /
   * Superman DCU draft (eddr_096fa61e7934d69005cad402b6ad67b8,
   * auto_approved 22:46, rewrite: rewritten v2). Headline and verdict
   * are the stored bytes; the summary is the stored one-sentence
   * shape (28 words, 1 sentence — pinned below). ONE model claim, NO
   * quote. An announcement, not a post: the topic is interesting but
   * there is NOTHING in it — no quote, no detail, no specifics about
   * WHAT he said.
   */
  const CORENSWET_HEADLINE = 'واکنش داوید کورنزوت به آینده‌اش در مقام سوپرمن دنیای DCU';
  const CORENSWET_SUMMARY =
    'داوید کورنزوت در تازه‌ترین گفت‌وگوی رسانه‌ای خود به آینده‌اش در مقام سوپرمن در دنیای جدید دی‌سی واکنش نشان داد و درباره ادامه مسیرش در این نقش صحبت کرد.';
  const CORENSWET_VERDICT = 'داوید کورنزوت درباره ادامه مسیرش در دنیای جدید دی‌سی صحبت کرده است.';
  const CORENSWET_CLAIM = {
    text: 'کورنزوت در گفت‌وگویی تازه درباره آینده‌اش در نقش سوپرمن صحبت کرده است.',
    evidenceIds: ['ev-0'],
  };

  it('the Corenswet fixture pins: 1 sentence, 28 words, 1 claim, no quote', () => {
    expect(countSummarySentences(CORENSWET_SUMMARY)).toBe(1);
    expect(countSummaryWords(CORENSWET_SUMMARY)).toBe(28);
  });

  it('the Corenswet draft is requires_review / insufficient_claims — NOT eligible_short', () => {
    const verdict = evaluateAutoPublishGate(
      docWithClaims([CORENSWET_CLAIM], cleanReport(1), {
        headlineFa: CORENSWET_HEADLINE,
        summaryFa: CORENSWET_SUMMARY,
        verdict: CORENSWET_VERDICT,
      }),
    );
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.reason).toBe('insufficient_claims');
    }
  });

  it('the same brief WITH a real quote is eligible_short: a quote is the second substance leg', () => {
    const verdict = evaluateAutoPublishGate(
      docWithClaims([CORENSWET_CLAIM], cleanReport(1), {
        headlineFa: CORENSWET_HEADLINE,
        summaryFa: CORENSWET_SUMMARY,
        verdict: CORENSWET_VERDICT,
        quote: {
          text: 'من هنوز سوپرمن هستم و منتظر ادامهٔ مسیرم.',
          attribution: 'داوید کورنزوت',
        },
      }),
    );
    expect(verdict.kind).toBe('eligible_short');
  });

  it('two copies of ONE fact are still ONE fact: a duplicated 1-claim brief with no quote stays insufficient_claims', () => {
    const verdict = evaluateAutoPublishGate(
      docWithClaims([CORENSWET_CLAIM, CORENSWET_CLAIM], cleanReport(2), {
        headlineFa: CORENSWET_HEADLINE,
        summaryFa: CORENSWET_SUMMARY,
        verdict: CORENSWET_VERDICT,
      }),
    );
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.reason).toBe('insufficient_claims');
    }
  });

  it('an empty quote text does not count: presence without words is no quote', () => {
    const verdict = evaluateAutoPublishGate(
      docWithClaims([CORENSWET_CLAIM], cleanReport(1), {
        headlineFa: CORENSWET_HEADLINE,
        summaryFa: CORENSWET_SUMMARY,
        verdict: CORENSWET_VERDICT,
        quote: { text: '   ', attribution: 'داوید کورنزوت' },
      }),
    );
    expect(verdict.kind).toBe('requires_review');
    if (verdict.kind === 'requires_review') {
      expect(verdict.reason).toBe('insufficient_claims');
    }
  });
});
