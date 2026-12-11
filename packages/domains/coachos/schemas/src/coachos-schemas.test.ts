import { describe, expect, it } from "vitest";
import {
  ApiErrorResponseSchema,
  AppSettingsSchema,
  MessageListResponseSchema,
  MessageRecordSchema,
  MessageRuleInputSchema,
  MessageRuleSchema,
  MessageTemplateSchema,
  SendMessageRequestSchema,
  SendMessageResponseSchema,
  SettingsResponseSchema,
  SettingsUpdateRequestSchema,
  TemplateUpsertRequestSchema,
  WhatsAppWebhookPayloadSchema,
} from "./index";

const VALID_TEMPLATE = {
  id: "tpl-1",
  name: "welcome_message",
  languageCode: "en_US",
  category: "UTILITY",
  bodyParams: [{ key: "name", defaultValue: "there", required: true }],
  enabled: true,
  updatedAt: "2026-11-30T00:00:00.000Z",
} as const;

const VALID_RULE = {
  id: "rule-1",
  name: "hello",
  triggerType: "keyword" as const,
  triggerPattern: "hello",
  templateName: "welcome_message",
  paramMapping: { name: "{{sender}}" },
  priority: 100,
  enabled: true,
  updatedAt: "2026-11-30T00:00:00.000Z",
};

const VALID_MESSAGE = {
  id: "msg-1",
  wamid: "wamid.ABC",
  direction: "inbound" as const,
  recipientOrSender: "6591234567",
  messageType: "text" as const,
  templateName: null,
  payloadJson: "{}",
  status: "received" as const,
  errorDetail: null,
  createdAt: "2026-11-30T00:00:00.000Z",
};

describe("SendMessageRequestSchema", () => {
  it("accepts a template send with a name", () => {
    const parsed = SendMessageRequestSchema.safeParse({
      to: "+65 9123 4567",
      templateName: "welcome_message",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.mode).toBe("template");
      expect(parsed.data.ignoreCooldown).toBe(false);
    }
  });

  it("rejects a template send without a templateName", () => {
    expect(SendMessageRequestSchema.safeParse({ to: "6591234567" }).success).toBe(
      false,
    );
  });

  it("requires text in text mode", () => {
    expect(
      SendMessageRequestSchema.safeParse({ to: "6591234567", mode: "text" })
        .success,
    ).toBe(false);
    expect(
      SendMessageRequestSchema.safeParse({
        to: "6591234567",
        mode: "text",
        text: "hi",
      }).success,
    ).toBe(true);
  });
});

describe("MessageTemplateSchema", () => {
  it("parses a valid template and defaults missing optional param fields", () => {
    const parsed = MessageTemplateSchema.safeParse({
      ...VALID_TEMPLATE,
      bodyParams: [{ key: "name" }],
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects a template without an id", () => {
    expect(
      MessageTemplateSchema.safeParse({ ...VALID_TEMPLATE, id: undefined }).success,
    ).toBe(false);
  });
});

describe("TemplateUpsertRequestSchema", () => {
  it("requires a non-empty name", () => {
    expect(TemplateUpsertRequestSchema.safeParse({ name: "" }).success).toBe(false);
    expect(TemplateUpsertRequestSchema.safeParse({ name: "promo" }).success).toBe(
      true,
    );
  });
});

describe("MessageRuleSchema / MessageRuleInputSchema", () => {
  it("accepts a valid rule", () => {
    expect(MessageRuleSchema.safeParse(VALID_RULE).success).toBe(true);
  });

  it("defaults triggerPattern and paramMapping on input", () => {
    const parsed = MessageRuleInputSchema.safeParse({
      name: "any",
      triggerType: "any_inbound",
      templateName: "welcome_message",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.triggerPattern).toBe("");
  });

  it("rejects an unknown trigger type", () => {
    expect(
      MessageRuleSchema.safeParse({ ...VALID_RULE, triggerType: "nope" }).success,
    ).toBe(false);
  });
});

describe("AppSettingsSchema / SettingsUpdateRequestSchema", () => {
  it("parses settings", () => {
    expect(
      AppSettingsSchema.safeParse({
        autoReplyEnabled: false,
        outboundEnabled: true,
        defaultLanguageCode: "en_US",
        defaultCooldownMinutes: 60,
        dailyOutboundCap: 200,
        updatedAt: "2026-11-30T00:00:00.000Z",
      }).success,
    ).toBe(true);
  });

  it("requires at least one of settings / rule in a PATCH", () => {
    expect(SettingsUpdateRequestSchema.safeParse({}).success).toBe(false);
    expect(
      SettingsUpdateRequestSchema.safeParse({ settings: { outboundEnabled: false } })
        .success,
    ).toBe(true);
  });
});

describe("MessageRecordSchema & response schemas", () => {
  it("parses a message record and the send/list responses", () => {
    expect(MessageRecordSchema.safeParse(VALID_MESSAGE).success).toBe(true);
    expect(
      SendMessageResponseSchema.safeParse({
        ok: true,
        message: { ...VALID_MESSAGE, direction: "outbound", status: "sent" },
      }).success,
    ).toBe(true);
    expect(
      MessageListResponseSchema.safeParse({ messages: [VALID_MESSAGE] }).success,
    ).toBe(true);
  });

  it("parses the settings response and error body", () => {
    expect(
      SettingsResponseSchema.safeParse({
        settings: {
          autoReplyEnabled: false,
          outboundEnabled: true,
          defaultLanguageCode: "en_US",
          defaultCooldownMinutes: 60,
          dailyOutboundCap: 200,
          updatedAt: "2026-11-30T00:00:00.000Z",
        },
        rules: [VALID_RULE],
      }).success,
    ).toBe(true);
    expect(
      ApiErrorResponseSchema.safeParse({
        error: "OUTBOUND_PAUSED",
        message: "paused",
      }).success,
    ).toBe(true);
  });
});

describe("WhatsAppWebhookPayloadSchema", () => {
  it("parses an inbound message envelope", () => {
    const payload = {
      object: "whatsapp_business_account",
      entry: [
        {
          id: "123",
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                metadata: { phone_number_id: "999" },
                messages: [
                  {
                    id: "wamid.ABC",
                    from: "6591234567",
                    timestamp: "1700000000",
                    type: "text",
                    text: { body: "hello" },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const parsed = WhatsAppWebhookPayloadSchema.safeParse(payload);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      const value = parsed.data.entry[0]!.changes![0]!.value;
      expect(value.messages?.[0]?.text?.body).toBe("hello");
    }
  });

  it("parses a status envelope and tolerates extra fields", () => {
    const parsed = WhatsAppWebhookPayloadSchema.safeParse({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "123",
          changes: [
            {
              field: "messages",
              value: {
                statuses: [{ id: "wamid.XYZ", status: "delivered", extra: true }],
                unexpected: "ignored",
              },
            },
          ],
        },
      ],
    });
    expect(parsed.success).toBe(true);
  });

  it("defaults entry to an empty array when absent", () => {
    const parsed = WhatsAppWebhookPayloadSchema.safeParse({});
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.entry).toEqual([]);
  });
});
