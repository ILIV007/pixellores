/**
 * Phase 76: pipeline fixtures carry a full article at the shared
 * 800-char evidence floor. Bodies already at/above the floor stay
 * verbatim (oversized/at-cap cases); the pad has no digits, dates or
 * entities, and snapshot hashes keep using the ORIGINAL body.
 */
export function fullArticleBody(body: string | null | undefined, title = ''): string {
  if ((body ?? '').length >= 800) {
    return body ?? '';
  }
  const base = (body ?? '').trim() === '' ? title : (body ?? '');
  return `${base} ${'جزئیات کامل خبر و زمینهٔ آن در متن آمده است. '.repeat(25)}`;
}

/** Stored-draft fixtures: extend ONLY the sourceReport excerpt to the
 * floor; claims, reports and every other stored byte stay as seeded. */
export function fullArticleDocumentJson(documentJson: string): string {
  const document = JSON.parse(documentJson) as Record<string, unknown>;
  const report = document['sourceReport'] as Record<string, unknown> | undefined;
  if (report !== undefined && typeof report['excerptText'] === 'string') {
    report['excerptText'] = fullArticleBody(report['excerptText']);
  }
  return JSON.stringify(document);
}
