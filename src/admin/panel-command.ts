/**
 * Slice 3 — the `/menu` argument parser (the R1.18.1 grammar discipline).
 *
 * Grammar (exactly one of):
 *   `/menu`           main panel
 *   `/menu mode`      mode screen
 *   `/menu cap`       cap screen
 *   `/menu cap <n>`   set a FREE-FORM daily cap (ADR-0097 §5: any
 *                     positive integer the admin types — no presets)
 *   `/menu cap auto`  clear the cap back to no-limit AUTO
 *   `/menu event`     event screen
 *   `/menu schedule`  schedule screen (combined panel §4)
 *   `/menu drafts`    drafts & queue screen (combined panel §5)
 *   `/menu posts`     channel-post housekeeping screen (slice 6)
 *   `/menu manual`    manual-post screen (combined panel §7)
 *   `/menu providers` providers screen (panel v2 §10)
 *   `/menu ai`        AI & Soul screen (combined panel §8)
 *   `/menu settings`  settings screen (combined panel §9)
 *   `/menu stats`     stats screen (combined panel §10)
 *   `/menu admins`    admins screen (combined panel §11)
 *   `/menu debug`     debug/status screen (combined panel §12)
 *   `/menu help`      help screen (combined panel §13)
 *
 * Validation happens BEFORE any store access:
 * - The remainder must be a single token — newlines, control characters
 *   and extra tokens are `invalid` — except the two-token `cap <n|auto>`
 *   form above.
 *
 * The parser is pure: it never touches D1, never logs, and never echoes
 * the rejected input (the caller renders the static invalid-usage text).
 */
import type { PanelScreen } from './panel-strings';
import { isValidDailyCap } from '../domain/publishing/publishing-settings';

export type MenuArgumentParse =
  | { readonly kind: 'main' }
  | { readonly kind: 'screen'; readonly screen: Exclude<PanelScreen, 'main'> }
  | { readonly kind: 'set_cap'; readonly cap: number }
  | { readonly kind: 'set_cap_auto' }
  | { readonly kind: 'invalid' };

const MENU_SCREENS: readonly string[] = [
  'mode',
  'cap',
  'event',
  'schedule',
  'drafts',
  'posts',
  'manual',
  'providers',
  'ai',
  'settings',
  'stats',
  'admins',
  'debug',
  'help',
];

function isMenuScreen(value: string): value is Exclude<PanelScreen, 'main'> {
  return (MENU_SCREENS as readonly string[]).includes(value);
}

/**
 * Parse the WHOLE remainder of `/menu` (the router already stripped the
 * command token and its separator). `undefined` is the documented
 * no-argument main-panel form.
 */
export function parseMenuArgument(remainder: string | undefined): MenuArgumentParse {
  if (remainder === undefined || remainder === '') {
    return { kind: 'main' };
  }
  // Newlines / control characters can never be part of a valid argument —
  // they are a grammar failure, never a separator. (Checked by code point,
  // not by a control-character regex — the lint rule forbids the latter.)
  if (
    [...remainder].some((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code < 0x20 || code === 0x7f;
    })
  ) {
    return { kind: 'invalid' };
  }
  const tokens = remainder.split(/[ \t]+/u);
  if (tokens.length === 2 && tokens[0] === 'cap') {
    // ADR-0097 §5 — `/menu cap <n|auto>`: the free-form cap setter.
    // 'auto' clears back to no-limit AUTO; a bare integer sets the cap.
    // Anything else (a second screen name, a non-number, 0, a negative)
    // is invalid — the number is validated by the domain rule, so the
    // parser and the store can never disagree about what a cap is.
    const value = tokens[1] ?? '';
    if (value === 'auto') {
      return { kind: 'set_cap_auto' };
    }
    if (!/^\d+$/u.test(value)) {
      return { kind: 'invalid' };
    }
    const cap = Number(value);
    return isValidDailyCap(cap) ? { kind: 'set_cap', cap } : { kind: 'invalid' };
  }
  if (tokens.length !== 1) {
    return { kind: 'invalid' };
  }
  const [screen] = tokens as [string | undefined];
  if (screen === undefined || !isMenuScreen(screen)) {
    return { kind: 'invalid' };
  }
  return { kind: 'screen', screen };
}
