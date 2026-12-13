import { describe, expect, it } from 'vitest';
import { ADMIN_APP_CSS, ADMIN_APP_JS } from '../../src/application/web-panel/web-panel-ui';
import { buildNewsRewriteUserPrompt } from '../../src/domain/ai/rewrite-prompt';
import { parseJobPayload } from '../../src/domain/jobs/payloads';
import { parseDraftDocument } from '../../src/application/web-panel/web-panel-service';

describe('phase 73 panel', () => {
  it('yellow pixelly, CSP-clean, Auto-post and all modes', () => {
    expect(ADMIN_APP_CSS).toContain('#ffd400');
    expect(ADMIN_APP_CSS).toContain('repeating-conic-gradient');
    expect(ADMIN_APP_JS).not.toContain('style=');
    expect(ADMIN_APP_JS).toContain('Auto-post');
    expect(ADMIN_APP_JS).toContain("'safe-auto'");
    expect(ADMIN_APP_JS).toContain('Re-rewrite (Gemini Soul)');
  });
  it('Iran toggle is grounded-only and manual payload is strict', () => {
    const p = buildNewsRewriteUserPrompt({
      headlineFa: 'h',
      summaryFa: 's',
      claimTexts: [],
      sourceName: 'x',
      iranAngle: true,
    });
    expect(p).toContain('حدس نزن');
    expect(
      parseJobPayload(
        'editorial.rewrite_draft',
        JSON.stringify({
          draftId: 'd1',
          manual: { requestId: 'abcd1234', closerShape: 'ps', iranAngle: true },
        }),
      ).ok,
    ).toBe(true);
    expect(
      parseJobPayload(
        'editorial.rewrite_draft',
        JSON.stringify({
          draftId: 'd1',
          manual: { requestId: 'abcd1234', closerShape: 'ps', iranAngle: true, text: 'x' },
        }),
      ).ok,
    ).toBe(false);
  });
  it('rewrite report + Exa provenance, no corroboration URLs', () => {
    const d = parseDraftDocument(
      JSON.stringify({
        headlineFa: 'h',
        summaryFa: 's',
        rewrite: {
          status: 'rewritten',
          model: 'g',
          closerShape: 'ps',
          iranAngle: true,
          manual: true,
        },
        enrichment: { source: 'exa_contents', chars: 9 },
        externalCorroboration: {
          source: 'exa_search',
          results: [{ url: 'https://x.test' }],
          matchedTokens: [],
        },
      }),
    );
    expect(d.rewrite).toMatchObject({ closerShape: 'ps', manual: true });
    expect(JSON.stringify(d.provenance)).not.toContain('x.test');
  });
});
