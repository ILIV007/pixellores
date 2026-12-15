import type { DbExecutor } from '../../adapters/db/db-executor';
import {
  listExpiredPendingInboundApprovals,
  transitionInboundApproval,
} from '../../adapters/db/inbound-store';
import { createAdminUiLanguageStore } from '../../adapters/db/admin-ui-language-store';
import { INBOUND_STRINGS } from '../../admin/inbound-strings';
import { escapeTelegramHtml, type TelegramSafeHtml } from '../../admin/telegram-html';
import { DEFAULT_ADMIN_UI_LANGUAGE } from '../../admin/ui-language';
import type { Logger } from '../../observability/logger';

/**
 * Phase 94 (ADR-0125, #27) — approval expiry sweep on the EXISTING
 * daytime cron tick (no new cron, quiet hours untouched): one indexed
 * (state, expires_at_ms) read, at most 5 rows, each guarded
 * pending -> expired exactly once, then a PV notice in the creator's
 * language. A notice failure never resurrects the row or blocks the
 * tick; a concurrent tap that won the transition gets no notice.
 */
export async function sweepExpiredInboundApprovals(deps: {
  readonly executor: DbExecutor;
  readonly nowMs: number;
  readonly logger: Logger;
  readonly sendNotice: (chatId: number, html: TelegramSafeHtml) => Promise<void>;
}): Promise<{ readonly expired: number }> {
  const rows = await listExpiredPendingInboundApprovals(deps.executor, {
    nowMs: deps.nowMs,
    limit: 5,
  });
  let expired = 0;
  for (const row of rows) {
    const moved = await transitionInboundApproval(deps.executor, {
      id: row.id,
      from: 'pending',
      to: 'expired',
      nowMs: deps.nowMs,
    });
    if (!moved) continue;
    expired += 1;
    try {
      const preference = await createAdminUiLanguageStore(deps.executor).findPreference(
        row.createdByUserId,
      );
      const ui = preference?.language ?? DEFAULT_ADMIN_UI_LANGUAGE;
      await deps.sendNotice(
        row.sourceChatId,
        escapeTelegramHtml(INBOUND_STRINGS.inboundExpiredNotice(row.category)[ui]),
      );
    } catch {
      deps.logger.warn('inbound.expiry_notice_failed', { errorCode: 'internal_error' });
    }
  }
  return { expired };
}
