import { describe, expect, it } from "vitest";
import type {
  MessageRule,
  MessageTemplate,
} from "@repo/coachos-schemas";
import {
  buildTemplateParameters,
  evaluateAutoReply,
  isDailyCapReached,
  isWithinCooldown,
  matchRule,
  resolveParamValue,
  selectMatchingRule,
  type MessagingControls,
} from "../lib/rules";

const template: MessageTemplate = {
  id: "tpl-1",
  name: "welcome_message",
  languageCode: "en_US",
  category: "UTILITY",
  bodyParams: [
    { key: "name", required: true },
    { key: "order", defaultValue: "n/a" },
  ],
  enabled: true,
  updatedAt: "2026-11-30T00:00:00.000Z",
};

const rule: MessageRule = {
  id: "rule-1",
  name: "hello",
  triggerType: "keyword",
  triggerPattern: "hello",
  templateName: "welcome_message",
  paramMapping: { name: "{{sender}}", order: "{{text}}" },
  priority: 100,
  enabled: true,
  updatedAt: "2026-11-30T00:00:00.000Z",
};

const controls: MessagingControls = {
  autoReplyEnabled: true,
  outboundEnabled: true,
  defaultLanguageCode: "en_US",
  defaultCooldownMinutes: 60,
  dailyOutboundCap: 200,
};

const context = { sender: "6591234567", text: "hello there", timestamp: "1700000000" };

describe("matchRule", () => {
  it("matches keywords case-insensitively as a substring", () => {
    expect(matchRule(rule, "Well HELLO friend")).toBe(true);
    expect(matchRule(rule, "goodbye")).toBe(false);
  });

  it("matches regex case-insensitively and never throws on an invalid pattern", () => {
    expect(matchRule({ ...rule, triggerType: "regex", triggerPattern: "^hi\\b" }, "Hi!")).toBe(
      true,
    );
    expect(matchRule({ ...rule, triggerType: "regex", triggerPattern: "(" }, "hi")).toBe(
      false,
    );
  });

  it("matches any_inbound regardless of text", () => {
    expect(matchRule({ ...rule, triggerType: "any_inbound" }, "")).toBe(true);
  });

  it("does not match an empty keyword/regex pattern", () => {
    expect(matchRule({ ...rule, triggerPattern: "" }, "hello")).toBe(false);
  });
});

describe("selectMatchingRule", () => {
  it("picks the lowest-priority enabled matching rule", () => {
    const low = { ...rule, id: "low", priority: 50 };
    const high = { ...rule, id: "high", priority: 10 };
    expect(selectMatchingRule([low, high], "hello")?.id).toBe("high");
  });

  it("ignores disabled rules", () => {
    expect(
      selectMatchingRule([{ ...rule, enabled: false }], "hello"),
    ).toBeNull();
  });

  it("returns null when nothing matches", () => {
    expect(selectMatchingRule([rule], "nope")).toBeNull();
  });
});

describe("resolveParamValue / buildTemplateParameters", () => {
  it("substitutes the sender/text/timestamp placeholders", () => {
    expect(resolveParamValue("{{sender}} said {{text}} @ {{timestamp}}", context)).toBe(
      "6591234567 said hello there @ 1700000000",
    );
  });

  it("orders parameters by the template slots, applying mapping then defaults", () => {
    expect(buildTemplateParameters(template, rule.paramMapping, context)).toEqual([
      "6591234567",
      "hello there",
    ]);
  });

  it("falls back to the slot default and then an empty string", () => {
    expect(buildTemplateParameters(template, {}, context)).toEqual(["", "n/a"]);
  });
});

describe("isWithinCooldown / isDailyCapReached", () => {
  const now = new Date("2026-11-30T12:00:00.000Z");

  it("treats a null or unparseable timestamp as not in cooldown", () => {
    expect(isWithinCooldown(null, 60, now)).toBe(false);
    expect(isWithinCooldown("not-a-date", 60, now)).toBe(false);
  });

  it("detects an active cooldown window", () => {
    expect(isWithinCooldown("2026-11-30T11:30:00.000Z", 60, now)).toBe(true);
    expect(isWithinCooldown("2026-11-30T10:00:00.000Z", 60, now)).toBe(false);
  });

  it("disables the cooldown when minutes <= 0", () => {
    expect(isWithinCooldown("2026-11-30T11:59:00.000Z", 0, now)).toBe(false);
  });

  it("reports the daily cap", () => {
    expect(isDailyCapReached(200, 200)).toBe(true);
    expect(isDailyCapReached(199, 200)).toBe(false);
    expect(isDailyCapReached(10, 0)).toBe(false);
  });
});

describe("evaluateAutoReply", () => {
  const base = {
    settings: controls,
    rules: [rule],
    resolveTemplate: () => template,
    optedOut: false,
    lastOutboundAt: null,
    dailyOutboundCount: 0,
    context,
  };

  it("sends the matched template with resolved parameters", () => {
    const decision = evaluateAutoReply(base);
    expect(decision).toMatchObject({
      send: true,
      languageCode: "en_US",
      parameters: ["6591234567", "hello there"],
    });
  });

  it("skips when auto-reply is disabled", () => {
    expect(
      evaluateAutoReply({ ...base, settings: { ...controls, autoReplyEnabled: false } }),
    ).toEqual({ send: false, reason: "auto_reply_disabled" });
  });

  it("skips when outbound is paused", () => {
    expect(
      evaluateAutoReply({ ...base, settings: { ...controls, outboundEnabled: false } }),
    ).toEqual({ send: false, reason: "outbound_paused" });
  });

  it("skips when no rule matches", () => {
    expect(evaluateAutoReply({ ...base, context: { ...context, text: "bye" } })).toEqual({
      send: false,
      reason: "no_matching_rule",
    });
  });

  it("skips when the template is missing or disabled", () => {
    expect(evaluateAutoReply({ ...base, resolveTemplate: () => null })).toMatchObject({
      send: false,
      reason: "template_not_found",
    });
    expect(
      evaluateAutoReply({ ...base, resolveTemplate: () => ({ ...template, enabled: false }) }),
    ).toMatchObject({ send: false, reason: "template_disabled" });
  });

  it("skips opted-out recipients, active cooldowns, and exhausted caps", () => {
    expect(evaluateAutoReply({ ...base, optedOut: true })).toMatchObject({
      send: false,
      reason: "recipient_opted_out",
    });
    expect(
      evaluateAutoReply({
        ...base,
        lastOutboundAt: "2026-11-30T11:59:00.000Z",
        now: new Date("2026-11-30T12:00:00.000Z"),
      }),
    ).toMatchObject({ send: false, reason: "cooldown_active" });
    expect(
      evaluateAutoReply({ ...base, dailyOutboundCount: 200 }),
    ).toMatchObject({ send: false, reason: "daily_cap_reached" });
  });
});
