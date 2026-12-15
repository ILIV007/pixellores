/**
 * ADR-0085 — the panel token minting seam, extracted from the v1 panel
 * service so the READY-post sender (cron + webhook) can mint the same
 * owner-bound `a:<token>` buttons without constructing the whole panel
 * service. The contract is unchanged: a row in `admin_action_tokens`
 * (permission `dashboard.view`, target `panel`, 10-minute TTL), the
 * owner row ensured first (the foreign-key discipline). The payload is
 * the panel's own JSON shape; parsing/validation stays in the panel
 * service's `parsePayload`.
 */
import type { DbExecutor } from '../../adapters/db/db-executor';
import { ensureOwnerRow } from '../../adapters/db/admin-manage-store';
import { issueActionToken } from '../../adapters/telegram/action-tokens';
import { randomToken } from '../../domain/admin-post/fingerprint';

/** The permission every panel token carries (held by every admin role). */
export const ADMIN_PANEL_TOKEN_PERMISSION = 'dashboard.view';

/** Panel callback tokens live 10 minutes (the v1 TTL, unchanged). */
export const ADMIN_PANEL_TOKEN_TTL_MS = 10 * 60 * 1000;

/** Stable action descriptors stored in admin_action_tokens rows. */
export const ADMIN_PANEL_TOKEN_ACTIONS = {
  showMain: 'panel.show_main',
  showMode: 'panel.show_mode',
  showCap: 'panel.show_cap',
  showEvent: 'panel.show_event',
  showSchedule: 'panel.show_schedule',
  showDrafts: 'panel.show_drafts',
  showPosts: 'panel.show_posts',
  showManual: 'panel.show_manual',
  showProviders: 'panel.show_providers',
  showAi: 'panel.show_ai',
  showSettings: 'panel.show_settings',
  showStats: 'panel.show_stats',
  showAdmins: 'panel.show_admins',
  showDebug: 'panel.show_debug',
  showHelp: 'panel.show_help',
  showDraft: 'panel.show_draft',
  showPost: 'panel.show_post',
  setMode: 'panel.set_mode',
  setCap: 'panel.set_cap',
  /** ADR-0092 §3 — switch the daily cap to AUTO. */
  setCapAuto: 'panel.set_cap_auto',
  setEvent: 'panel.set_event',
  toggleApproval: 'panel.toggle_approval',
  /** ADR-0092 §7 — the auto-post switch (replaces the old Bot On/Off). */
  toggleAutoPost: 'panel.toggle_auto_post',
  toggleInboundApproval: 'panel.toggle_inbound_approval',
  toggleProvider: 'panel.toggle_provider',
  toggleAutoPin: 'panel.toggle_auto_pin',
  setRetention: 'panel.set_retention',
  clearQueueRequest: 'panel.clear_queue_request',
  clearQueueConfirm: 'panel.clear_queue_confirm',
  draftApprove: 'panel.draft_approve',
  draftReject: 'panel.draft_reject',
  draftReevaluate: 'panel.draft_reevaluate',
  draftPublish: 'panel.draft_publish',
  manualProvider: 'panel.manual_provider',
  manualCategory: 'panel.manual_category',
  manualDryRun: 'panel.manual_dry_run',
  readySendNow: 'panel.ready_send_now',
  readyCancel: 'panel.ready_cancel',
  readyNoop: 'panel.ready_noop',
  postPin: 'panel.post_pin',
  postUnpin: 'panel.post_unpin',
  postEdit: 'panel.post_edit',
  postDeleteRequest: 'panel.post_delete_request',
  postDeleteConfirm: 'panel.post_delete_confirm',
  setAutoPin: 'panel.set_auto_pin',
  setLanguage: 'panel.set_language',
  showLanguage: 'panel.show_language',
  reloadAi: 'panel.reload_ai',
  viewSoulFull: 'panel.view_soul_full',
  addAdminPointer: 'panel.add_admin_pointer',
  forceTick: 'panel.force_tick',
  testAi: 'panel.test_ai',
  testAllSources: 'panel.test_all_sources',
  healthCheckAll: 'panel.health_check_all',
} as const;

export async function mintPanelToken(
  executor: DbExecutor,
  ownerTelegramId: number | undefined,
  input: {
    readonly telegramUserId: number;
    readonly action: string;
    readonly payload: Record<string, unknown>;
    readonly targetId: string;
    readonly nowMs: number;
  },
): Promise<string> {
  // The owner row must exist BEFORE any token bound to the owner is
  // issued (the admin_action_tokens foreign key). Idempotent — the
  // admin-manage-service discipline.
  if (ownerTelegramId !== undefined) {
    await ensureOwnerRow(executor, { ownerTelegramId, nowMs: input.nowMs });
  }
  const token = randomToken();
  await issueActionToken(executor, {
    token,
    telegramUserId: input.telegramUserId,
    permission: ADMIN_PANEL_TOKEN_PERMISSION,
    action: input.action,
    targetType: 'panel',
    targetId: input.targetId,
    payloadJson: JSON.stringify(input.payload),
    expiresAtMs: input.nowMs + ADMIN_PANEL_TOKEN_TTL_MS,
    nowMs: input.nowMs,
  });
  return token;
}
