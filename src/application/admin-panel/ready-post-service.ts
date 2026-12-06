/**
 * ADR-0085 — the READY-post sender (design §7 / §19.1): the single place
 * a queued publication is previewed to the owner's PV BEFORE the next
 * bridge tick, with Send Now / Cancel (auto mode) or Publish / Reject
 * (approval mode) buttons.
 *
 * At-most-once per publication, no retry, no new tables: the cron calls
 * `sendReadyPost` for THIS pass's newly-enqueued publications only (the
 * bridge report's `enqueuedPublications`). A send failure is a logged
 * warn — the publication still publishes on the next tick. The buttons
 * are owner-bound panel tokens (10-min TTL, the panel contract); the
 * panel service owns their meaning (`ready_send_now` / `ready_cancel`).
 *
 * The header is PREPENDED to the rendered post envelope (entities
 * shifted by the header's UTF-16 length, re-validated through
 * `createRichTextEnvelope`); on validation failure (4096 overflow) the
 * fallback is two messages — header first, then the post with buttons.
 * The post is rendered by the SAME `renderEditorialPostText` the
 * scheduler sends, so the preview is exactly what the channel gets.
 */
import type { DbExecutor } from '../../adapters/db/db-executor';
import type { Logger } from '../../observability/logger';
import {
  findDraftById,
  findLastGateOutcome,
  findStorySourceForManual,
} from '../../adapters/db/editorial-store';
import {
  findPublicationById,
  listPublicationMediaUsages,
  listPublicationMessages,
} from '../../adapters/db/publication-outbox-store';
import { effectiveDailyCap, tehranDateOf } from '../../domain/publishing/publishing-settings';
import {
  readPublishingSettings,
  readTodayCounts,
} from '../../adapters/db/publishing-settings-store';
import { renderEditorialPostText } from '../../domain/admin-post/editorial-post-render';
import {
  createRichTextEnvelope,
  type RichTextEnvelope,
} from '../../domain/telegram/rich-text-envelope';
import type {
  TelegramBotApiClient,
  TelegramRichBlock,
  TelegramRichTextClient,
} from '../../adapters/telegram/bot-api-client';
import { formatCallbackData } from '../../admin/callback-tokens';
import { tehranTimeHHMM } from '../../shared/time/tehran-day';
import type { AdminPanelUiStrings } from '../../admin/panel-strings';
import { ADMIN_PANEL_TOKEN_ACTIONS } from './panel-tokens';

export type ReadyPostMode = 'auto' | 'approval';

export type ReadyPostSendResult =
  | { readonly kind: 'sent'; readonly messageId: number }
  | {
      readonly kind: 'skipped';
      readonly reason: 'not_pending' | 'draft_missing' | 'render_failed';
    }
  | { readonly kind: 'failed'; readonly reason: 'send_failed' };

/**
 * ADR-0094 — the rich `✅ Published` report (the Link 5 / manual-publish
 * owner report, replacing the one-line `readyPublishedLine`): the post's
 * headline, the post link, and the complete practical details. Best-effort
 * like the old line — a failed report never fails the publish.
 */
export type PublishedReportSendResult =
  | { readonly kind: 'sent'; readonly messageId: number; readonly rich: boolean }
  | {
      readonly kind: 'skipped';
      readonly reason: 'not_published' | 'draft_missing';
    }
  | { readonly kind: 'failed'; readonly reason: 'send_failed' };

export interface ReadyPostService {
  sendReadyPost(input: {
    readonly publicationId: string;
    readonly mode: ReadyPostMode;
    readonly strings: AdminPanelUiStrings;
    readonly nowMs: number;
  }): Promise<ReadyPostSendResult>;
  sendDryRunPreview(input: {
    readonly draftId: string;
    readonly strings: AdminPanelUiStrings;
    readonly nowMs: number;
  }): Promise<ReadyPostSendResult>;
  /**
   * ADR-0094 — send the rich `✅ Published` report for a publication
   * that just sent (the tick's Link 5 and the manual-publish report
   * share this ONE builder, so both paths report identically). The
   * destination supplies the channel username for the post link
   * (`@pixellores` ⇒ `https://t.me/pixellores/<id>`).
   */
  sendPublishedReport(input: {
    readonly publicationId: string;
    readonly destination: string;
    readonly strings: AdminPanelUiStrings;
    readonly nowMs: number;
  }): Promise<PublishedReportSendResult>;
}

type ReadyBotApi = TelegramRichTextClient & Pick<TelegramBotApiClient, 'editMessageText'>;

export function createReadyPostService(deps: {
  readonly executor: DbExecutor;
  readonly ownerChatId: number;
  readonly ownerTelegramId: number;
  readonly botApi: ReadyBotApi;
  readonly logger: Logger;
  readonly mintToken: (input: {
    readonly telegramUserId: number;
    readonly action: string;
    readonly payload: Record<string, unknown>;
    readonly targetId: string;
    readonly nowMs: number;
  }) => Promise<string>;
}): ReadyPostService {
  const { executor, ownerChatId, ownerTelegramId, botApi, logger, mintToken } = deps;

  async function readyButtons(input: {
    readonly publicationId: string;
    readonly mode: ReadyPostMode;
    readonly strings: AdminPanelUiStrings;
    readonly nowMs: number;
  }): Promise<{
    readonly inline_keyboard: readonly (readonly {
      readonly text: string;
      readonly callbackData: string;
    }[])[];
  }> {
    const [first, second] = await Promise.all([
      mintToken({
        telegramUserId: ownerTelegramId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.readyCancel,
        payload: { op: 'ready_cancel', publicationId: input.publicationId },
        targetId: input.publicationId,
        nowMs: input.nowMs,
      }),
      mintToken({
        telegramUserId: ownerTelegramId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.readySendNow,
        payload: { op: 'ready_send_now', publicationId: input.publicationId },
        targetId: input.publicationId,
        nowMs: input.nowMs,
      }),
    ]);
    // Auto: Cancel first (the safe action is the leftmost); approval:
    // Publish first (the review action is the leftmost) — and the
    // second button reads Reject there (design §7), not Cancel.
    const cancelButton = {
      text:
        input.mode === 'approval'
          ? input.strings.readyRejectButton
          : input.strings.readyCancelButton,
      callbackData: formatCallbackData(first),
    };
    const sendButton = {
      text:
        input.mode === 'approval'
          ? input.strings.readyPublishButton
          : input.strings.readySendButton,
      callbackData: formatCallbackData(second),
    };
    return {
      inline_keyboard: [
        input.mode === 'approval' ? [sendButton, cancelButton] : [cancelButton, sendButton],
      ],
    };
  }

  /** Prepend the header to the post envelope (entities shifted, re-validated). */
  function withHeader(
    header: string,
    envelope: RichTextEnvelope,
  ): { readonly ok: true; readonly envelope: RichTextEnvelope } | { readonly ok: false } {
    const text = `${header}\n\n${envelope.text}`;
    const shift = header.length + 2;
    const outcome = createRichTextEnvelope({
      kind: 'text',
      text,
      entities: envelope.entities.map((entity) => ({
        ...entity,
        offset: entity.offset + shift,
      })),
    });
    return outcome.ok ? { ok: true, envelope: outcome.envelope } : { ok: false };
  }

  async function sendPreview(input: {
    readonly documentJson: string;
    readonly header: string;
    readonly buttons?: {
      readonly inline_keyboard: readonly (readonly {
        readonly text: string;
        readonly callbackData: string;
      }[])[];
    };
    readonly nowMs: number;
  }): Promise<ReadyPostSendResult> {
    const rendered = renderEditorialPostText(input.documentJson);
    if (!rendered.ok) {
      logger.warn('admin.ready_post.render_failed', { reason: rendered.reason });
      return { kind: 'skipped', reason: 'render_failed' };
    }
    try {
      const headed = withHeader(input.header, rendered.envelope);
      if (!headed.ok) {
        // 4096 overflow (or any envelope-rule violation): two messages —
        // the header first (plain), then the post with its buttons. A
        // header that itself cannot form an envelope degrades to the
        // post alone — the preview is the part that matters.
        const headerOutcome = createRichTextEnvelope({
          kind: 'text',
          text: input.header,
          entities: [],
        });
        if (headerOutcome.ok) {
          await botApi.sendMessageRich({ chatId: ownerChatId, content: headerOutcome.envelope });
        }
        const sent = await botApi.sendMessageRich({
          chatId: ownerChatId,
          content: rendered.envelope,
          replyMarkup: input.buttons,
        });
        return { kind: 'sent', messageId: sent.messageId };
      }
      const sent = await botApi.sendMessageRich({
        chatId: ownerChatId,
        content: headed.envelope,
        replyMarkup: input.buttons,
      });
      return { kind: 'sent', messageId: sent.messageId };
    } catch (error) {
      logger.warn('admin.ready_post.send_failed', {
        reason: error instanceof Error ? error.name : 'unknown',
      });
      return { kind: 'failed', reason: 'send_failed' };
    }
  }

  return {
    async sendReadyPost(input) {
      const publication = await findPublicationById(executor, input.publicationId);
      if (
        publication === null ||
        (publication.status !== 'pending' && publication.status !== 'retry_wait')
      ) {
        return { kind: 'skipped', reason: 'not_pending' };
      }
      const draft = await findDraftById(executor, publication.draft_id);
      if (draft === null) {
        return { kind: 'skipped', reason: 'draft_missing' };
      }
      const buttons = await readyButtons({
        publicationId: input.publicationId,
        mode: input.mode,
        strings: input.strings,
        nowMs: input.nowMs,
      });
      const header = `${input.strings.readyTitle}\n${input.strings.readyNextTickLine}`;
      return sendPreview({
        documentJson: draft.document_json,
        header,
        buttons,
        nowMs: input.nowMs,
      });
    },

    async sendDryRunPreview(input) {
      const draft = await findDraftById(executor, input.draftId);
      if (draft === null) {
        return { kind: 'skipped', reason: 'draft_missing' };
      }
      return sendPreview({
        documentJson: draft.document_json,
        header: input.strings.readyDryRunTitle,
        nowMs: input.nowMs,
      });
    },

    async sendPublishedReport(input) {
      const publication = await findPublicationById(executor, input.publicationId);
      if (publication === null || publication.status !== 'published') {
        return { kind: 'skipped', reason: 'not_published' };
      }
      const draft = await findDraftById(executor, publication.draft_id);
      if (draft === null) {
        return { kind: 'skipped', reason: 'draft_missing' };
      }
      const s = input.strings;
      const headline = readDraftHeadline(draft.document_json) ?? draft.id;
      const docSourceName = readDraftSourceName(draft.document_json);
      const info =
        docSourceName === null
          ? await findStorySourceForManual(executor, { storyId: draft.story_id })
          : null;
      const sourceName = docSourceName ?? info?.sourceName ?? '—';
      const messages = await listPublicationMessages(executor, input.publicationId);
      const messageId = messages[0]?.message_id;
      const username = input.destination.startsWith('@') ? input.destination.slice(1) : null;
      const postLink =
        messageId !== undefined && username !== null
          ? `https://t.me/${username}/${messageId}`
          : null;
      const usages = await listPublicationMediaUsages(executor, input.publicationId);
      const photoPresent = usages.length > 0;
      const gateOutcome = await findLastGateOutcome(executor, draft.id);
      const format =
        gateOutcome === 'eligible_short' ? s.publishedFormatShort : s.publishedFormatMain;
      const counts = await readTodayCounts(executor, { nowMs: input.nowMs });
      const settings = await readPublishingSettings(executor);
      const cap = effectiveDailyCap(settings.cap, counts.tehranDate);
      const publishedAt = `${tehranDateOf(input.nowMs)} ${tehranTimeHHMM(input.nowMs)}`;
      const detailRows: readonly (readonly [string, string])[] = [
        [s.manualReportSourceLabel, sourceName],
        [s.publishedFormatLabel, format],
        [s.manualReportPublishedLabel, publishedAt],
        [s.publishedPhotoLabel, photoPresent ? s.publishedPhotoYes : s.publishedPhotoNo],
        [s.publishedTodayLabel, `${counts.counted} / ${cap}`],
        [s.publishedWhyLabel, publishedWhy(publication.id, publication.approval_mode, s)],
      ];
      const blocks: readonly TelegramRichBlock[] = [
        { type: 'heading', text: s.readyPublishedTitle, size: 1 },
        { type: 'paragraph', text: [{ type: 'bold', text: headline }] },
        {
          type: 'paragraph',
          text:
            postLink === null
              ? `${s.publishedLinkLabel} —`
              : [
                  { type: 'bold', text: `${s.publishedLinkLabel} ` },
                  { type: 'url', text: `t.me/${username}/${messageId}`, url: postLink },
                ],
        },
        { type: 'divider' },
        {
          type: 'table',
          cells: detailRows.map(([label, value]) => [
            { text: label, is_header: true },
            { text: value },
          ]),
        },
        { type: 'paragraph', text: [{ type: 'code', text: publication.id }] },
      ];
      try {
        if (typeof botApi.sendRichMessageBlocks === 'function') {
          const sent = await botApi.sendRichMessageBlocks({ chatId: ownerChatId, blocks });
          return { kind: 'sent', messageId: sent.messageId, rich: true };
        }
      } catch (error) {
        logger.warn('admin.published_report.rich_failed', {
          reason: error instanceof Error ? error.name : 'unknown',
        });
      }
      // Plain fallback — the same content as one text envelope: a rich
      // failure never loses the report.
      const plain = createRichTextEnvelope({
        kind: 'text',
        text: [
          s.readyPublishedTitle,
          headline,
          `${s.publishedLinkLabel} ${postLink ?? '—'}`,
          ...detailRows.map(([label, value]) => `${label} ${value}`),
          publication.id,
        ].join('\n'),
        entities: [],
      });
      if (!plain.ok) {
        return { kind: 'failed', reason: 'send_failed' };
      }
      try {
        const sent = await botApi.sendMessageRich({ chatId: ownerChatId, content: plain.envelope });
        return { kind: 'sent', messageId: sent.messageId, rich: false };
      } catch (error) {
        logger.warn('admin.published_report.send_failed', {
          reason: error instanceof Error ? error.name : 'unknown',
        });
        return { kind: 'failed', reason: 'send_failed' };
      }
    },
  };
}

/** The READY-post compact report line (design §7): HH:MM · #msgId · publicationId. */
export function readyPublishedLine(
  strings: AdminPanelUiStrings,
  input: { readonly nowMs: number; readonly messageId: number; readonly publicationId: string },
): string {
  return strings.readyPublishedLine(
    tehranTimeHHMM(input.nowMs),
    input.messageId,
    input.publicationId,
  );
}

/** The stored draft headline (`headlineFa`), or null when absent/unparsable. */
function readDraftHeadline(documentJson: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(documentJson) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const headline = (parsed as Record<string, unknown>)['headlineFa'];
  return typeof headline === 'string' && headline.length > 0 ? headline : null;
}

/** The stored draft source name (`sourceReport.sourceName`), or null. */
function readDraftSourceName(documentJson: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(documentJson) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const sourceReport = (parsed as Record<string, unknown>)['sourceReport'];
  if (sourceReport === null || typeof sourceReport !== 'object' || Array.isArray(sourceReport)) {
    return null;
  }
  const sourceName = (sourceReport as Record<string, unknown>)['sourceName'];
  return typeof sourceName === 'string' && sourceName.length > 0 ? sourceName : null;
}

/** The report's "why it published" line: the id prefix names the route. */
function publishedWhy(
  publicationId: string,
  approvalMode: 'auto' | 'safe_auto' | 'approval',
  strings: AdminPanelUiStrings,
): string {
  if (publicationId.startsWith('pub:manual:')) return strings.publishedWhyManual;
  if (publicationId.startsWith('pub:human:')) return strings.publishedWhyHuman;
  if (publicationId.startsWith('pub:auto:')) return strings.publishedWhyAuto;
  return approvalMode === 'approval' ? strings.publishedWhyHuman : strings.publishedWhyAuto;
}
