import type { AdminUiLanguage } from './ui-language';

/**
 * Slice 4 — owner-facing strings for the inbound AI-admin pipeline.
 * English-first; Persian is the owner's language. Same `Localized` shape
 * as `admin-post-strings.ts` (a plain EN/FA record; function-valued
 * entries take their arguments first and return the record). Category
 * names stay the stable English token in both languages (they are also
 * the stored category value).
 */
export type Localized = Readonly<Record<AdminUiLanguage, string>>;

export const INBOUND_STRINGS = {
  inboundPublished: (category: string): Localized => ({
    en: `Published to the channel — ${category}.`,
    fa: `در کانال منتشر شد — ${category}.`,
  }),
  inboundEdited: {
    en: 'Channel post updated in place.',
    fa: 'پست کانال در جای خود به‌روزرسانی شد.',
  } satisfies Localized,
  inboundEditFailed: {
    en: 'The channel post could not be fully updated — please check the channel.',
    fa: 'پست کانال کامل به‌روزرسانی نشد — لطفاً کانال را بررسی کنید.',
  } satisfies Localized,
  inboundApprovalPreviewHeader: (
    category: string,
    partCount: number,
    hours: number,
  ): Localized => ({
    en: `Approval preview — ${category}${partCount > 1 ? ` · ${partCount} parts` : ''}. This preview expires in ${hours} hours.`,
    fa: `پیش‌نمایش تایید — ${category}${partCount > 1 ? ` · ${partCount} بخش` : ''}. این پیش‌نمایش تا ${hours} ساعت دیگر منقضی می‌شود.`,
  }),
  inboundApproveButton: {
    en: '✅ Publish',
    fa: '✅ انتشار',
  } satisfies Localized,
  inboundRejectButton: {
    en: '❌ Reject',
    fa: '❌ رد',
  } satisfies Localized,
  inboundEditButton: {
    en: '✏️ Edit',
    fa: '✏️ ویرایش',
  } satisfies Localized,
  inboundEditInstructions: {
    en: 'Edit your original message — I’ll send a fresh preview.',
    fa: 'پیام اصلی را ویرایش کن — پیش‌نمایش تازه می‌فرستم.',
  } satisfies Localized,
  inboundPreviewAlreadyDecided: {
    en: 'This preview was already decided — send the post again for a new version.',
    fa: 'این پیش‌نمایش قبلاً تعیین تکلیف شده — برای نسخهٔ تازه، پست را دوباره بفرستید.',
  } satisfies Localized,
  inboundRejected: {
    en: 'Rejected — nothing was published.',
    fa: 'رد شد — چیزی منتشر نشد.',
  } satisfies Localized,
  inboundApprovalExpired: {
    en: 'This preview expired (24 hours). Send the post again to publish it.',
    fa: 'این پیش‌نمایش منقضی شده است (۲۴ ساعت). برای انتشار، پست را دوباره بفرستید.',
  } satisfies Localized,
  inboundUnsafeLink: {
    en: 'This post contains a piracy/download or magnet link that can never be published. Nothing was sent.',
    fa: 'این پست لینک دانلود غیرقانونی یا magnet دارد که هرگز قابل انتشار نیست. چیزی ارسال نشد.',
  } satisfies Localized,
  inboundInvalidContent: {
    en: 'This post could not be read safely (oversized or malformed caption/formatting). Nothing was sent — please resend it as plain text or a shorter caption.',
    fa: 'این پست به‌صورت امن خوانده نشد (کپشن یا قالب‌بندی بیش‌ازحد بزرگ یا خراب است). چیزی ارسال نشد — لطفاً به‌صورت متن ساده یا کپشن کوتاه‌تر دوباره بفرستید.',
  } satisfies Localized,
  inboundAlreadyPending: {
    en: 'This post already has a pending approval preview.',
    fa: 'این پست از قبل یک پیش‌نمایش تایید در انتظار دارد.',
  } satisfies Localized,
  inboundReportPublished: {
    en: '✅ Published to the channel',
    fa: '✅ در کانال منتشر شد',
  } satisfies Localized,
  inboundReportFailed: {
    en: '⚠️ Publish not confirmed',
    fa: '⚠️ انتشار تأیید نشد',
  } satisfies Localized,
  inboundReportDetail: (input: {
    readonly category: string;
    readonly parts: number;
    readonly model: string | undefined;
    readonly time: string;
    readonly outcome: string;
  }): Localized => ({
    en: `Category: ${input.category}\nParts: ${input.parts}\nRewrite: ${input.model ?? 'cleaned text (no AI rewrite)'}\nTehran: ${input.time}\n${input.outcome}`,
    fa: `دسته: ${input.category}\nبخش‌ها: ${input.parts}\nبازنویسی: ${input.model ?? 'متن تمیز (بدون بازنویسی AI)'}\nتهران: ${input.time}\n${input.outcome}`,
  }),
  inboundReportMessages: (ids: string): Localized => ({
    en: `Channel messages: ${ids}`,
    fa: `پیام‌های کانال: ${ids}`,
  }),
  inboundExpiredNotice: (category: string): Localized => ({
    en: `⌛ An approval preview (${category}) expired after 24 hours — nothing was published. Send the post again if you still want it.`,
    fa: `⌛ یک پیش‌نمایش تایید (${category}) بعد از ۲۴ ساعت منقضی شد — چیزی منتشر نشد. اگر هنوز می‌خواهید، پست را دوباره بفرستید.`,
  }),
} as const;

export type InboundStrings = typeof INBOUND_STRINGS;
