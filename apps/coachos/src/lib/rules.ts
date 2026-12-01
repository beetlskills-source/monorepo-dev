/**
 * Deterministic auto-response rule evaluation.
 *
 * Pure functions (no D1, no fetch) so the matching, parameter building, cooldown
 * and cap logic can be unit-tested in isolation. The webhook route fetches the
 * settings/rules/templates and the cooldown/cap inputs, then calls
 * {@link evaluateAutoReply} to decide what to send.
 */

import type {
  AppSettings,
  MessageRule,
  MessageTemplate,
} from "@repo/coachos-schemas";

/** The subset of `app_settings` the rule engine reads. */
export type MessagingControls = Pick<
  AppSettings,
  | "autoReplyEnabled"
  | "outboundEnabled"
  | "defaultLanguageCode"
  | "defaultCooldownMinutes"
  | "dailyOutboundCap"
>;

/** Values an inbound message contributes to parameter placeholders. */
export interface RuleContext {
  /** Digits-only sender phone number. */
  sender: string;
  /** Inbound text body (empty for non-text messages). */
  text: string;
  /** Event timestamp (ISO or WhatsApp epoch-seconds string). */
  timestamp: string;
}

/** Placeholder tokens usable in a rule's `paramMapping` values. */
export const RULE_PLACEHOLDER_SENDER = "{{sender}}";
export const RULE_PLACEHOLDER_TEXT = "{{text}}";
export const RULE_PLACEHOLDER_TIMESTAMP = "{{timestamp}}";

/**
 * Whether a rule's trigger matches an inbound text body. `keyword` is a
 * case-insensitive substring test, `regex` is a case-insensitive pattern
 * (an invalid pattern never matches), and `any_inbound` always matches.
 */
export function matchRule(rule: MessageRule, text: string): boolean {
  switch (rule.triggerType) {
    case "any_inbound":
      return true;
    case "keyword":
      if (rule.triggerPattern === "") return false;
      return text.toLowerCase().includes(rule.triggerPattern.toLowerCase());
    case "regex": {
      if (rule.triggerPattern === "") return false;
      try {
        return new RegExp(rule.triggerPattern, "i").test(text);
      } catch {
        return false;
      }
    }
    default:
      return false;
  }
}

/**
 * Pick the highest-priority enabled rule whose trigger matches `text`. Rules are
 * ordered by ascending `priority` (lower runs first); ties keep their input
 * order. Returns `null` when nothing matches.
 */
export function selectMatchingRule(
  rules: readonly MessageRule[],
  text: string,
): MessageRule | null {
  const candidates = rules
    .filter((rule) => rule.enabled)
    .slice()
    .sort((a, b) => a.priority - b.priority);
  for (const rule of candidates) {
    if (matchRule(rule, text)) return rule;
  }
  return null;
}

/** Substitute the inbound placeholders in a mapping value. */
export function resolveParamValue(value: string, context: RuleContext): string {
  return value
    .split(RULE_PLACEHOLDER_SENDER)
    .join(context.sender)
    .split(RULE_PLACEHOLDER_TEXT)
    .join(context.text)
    .split(RULE_PLACEHOLDER_TIMESTAMP)
    .join(context.timestamp);
}

/**
 * Build the ordered body parameter list for a template from a rule's mapping.
 * The template's `bodyParams` defines the order; each slot resolves from the
 * rule mapping (placeholders substituted), then its `defaultValue`, then `""`.
 */
export function buildTemplateParameters(
  template: MessageTemplate,
  mapping: Record<string, string>,
  context: RuleContext,
): string[] {
  return template.bodyParams.map((param) => {
    const mapped = mapping[param.key];
    if (mapped !== undefined) return resolveParamValue(mapped, context);
    return param.defaultValue ?? "";
  });
}

/**
 * Whether the cooldown window since the last outbound message is still active.
 * A `null` `lastSentAt` (no prior send) is never in cooldown; a non-positive
 * `cooldownMinutes` disables the check.
 */
export function isWithinCooldown(
  lastSentAt: string | null,
  cooldownMinutes: number,
  now: Date,
): boolean {
  if (!lastSentAt || cooldownMinutes <= 0) return false;
  const last = Date.parse(lastSentAt);
  if (Number.isNaN(last)) return false;
  return now.getTime() - last < cooldownMinutes * 60_000;
}

/** Whether the rolling daily outbound count has reached the configured cap. */
export function isDailyCapReached(count: number, cap: number): boolean {
  if (cap <= 0) return false;
  return count >= cap;
}

/** Reason an auto-reply was suppressed (for logging / diagnostics). */
export type DispatchSkipReason =
  | "auto_reply_disabled"
  | "outbound_paused"
  | "no_matching_rule"
  | "template_not_found"
  | "template_disabled"
  | "recipient_opted_out"
  | "cooldown_active"
  | "daily_cap_reached";

export type AutoReplyDecision =
  | {
      send: true;
      rule: MessageRule;
      template: MessageTemplate;
      languageCode: string;
      parameters: string[];
    }
  | { send: false; reason: DispatchSkipReason; rule?: MessageRule };

export interface AutoReplyInput {
  settings: MessagingControls;
  /** All rules (enabled state is filtered here). */
  rules: readonly MessageRule[];
  /** Resolve a template by its exact WhatsApp name. */
  resolveTemplate: (name: string) => MessageTemplate | null | undefined;
  /** Whether the sender is on the opt-out list. */
  optedOut: boolean;
  /** ISO timestamp of the last outbound message to the sender, or `null`. */
  lastOutboundAt: string | null;
  /** Rolling 24h outbound count (all recipients). */
  dailyOutboundCount: number;
  context: RuleContext;
  /** Injectable clock, mainly for tests. */
  now?: Date;
}

/**
 * Decide whether an inbound message should trigger an automatic template send,
 * and with which parameters. Enforces, in order: the app-level auto-reply and
 * outbound toggles, a matching enabled rule, an enabled template, the recipient
 * opt-out list, the per-recipient cooldown, and the rolling daily cap.
 */
export function evaluateAutoReply(input: AutoReplyInput): AutoReplyDecision {
  const { settings } = input;
  if (!settings.autoReplyEnabled) {
    return { send: false, reason: "auto_reply_disabled" };
  }
  if (!settings.outboundEnabled) {
    return { send: false, reason: "outbound_paused" };
  }

  const rule = selectMatchingRule(input.rules, input.context.text);
  if (!rule) {
    return { send: false, reason: "no_matching_rule" };
  }

  const template = input.resolveTemplate(rule.templateName);
  if (!template) {
    return { send: false, reason: "template_not_found", rule };
  }
  if (!template.enabled) {
    return { send: false, reason: "template_disabled", rule };
  }

  if (input.optedOut) {
    return { send: false, reason: "recipient_opted_out", rule };
  }

  const now = input.now ?? new Date();
  if (
    isWithinCooldown(
      input.lastOutboundAt,
      settings.defaultCooldownMinutes,
      now,
    )
  ) {
    return { send: false, reason: "cooldown_active", rule };
  }

  if (isDailyCapReached(input.dailyOutboundCount, settings.dailyOutboundCap)) {
    return { send: false, reason: "daily_cap_reached", rule };
  }

  return {
    send: true,
    rule,
    template,
    languageCode: template.languageCode || settings.defaultLanguageCode,
    parameters: buildTemplateParameters(
      template,
      rule.paramMapping,
      input.context,
    ),
  };
}
