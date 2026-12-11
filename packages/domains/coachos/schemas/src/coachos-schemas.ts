import { z } from "zod";

/**
 * Shared, framework-agnostic Zod schemas for the `coachos` WhatsApp Cloud API
 * app. These are the runtime source of truth for request/response validation
 * and the derived TypeScript types used by `apps/coachos` (see `SPEC.md`).
 */

/* -------------------------------------------------------------------------- */
/* Enums & primitives                                                         */
/* -------------------------------------------------------------------------- */

/** Outbound message mode: an approved template, or a free-form text message. */
export const SendModeSchema = z.enum(["template", "text"]);
export type SendMode = z.infer<typeof SendModeSchema>;

/** Message direction as persisted in D1 (`messages.direction`). */
export const MessageDirectionSchema = z.enum(["inbound", "outbound"]);
export type MessageDirection = z.infer<typeof MessageDirectionSchema>;

/** Message type as persisted in D1 (`messages.message_type`). */
export const MessageTypeSchema = z.enum(["text", "template", "interactive", "other"]);
export type MessageType = z.infer<typeof MessageTypeSchema>;

/** Delivery/lifecycle status persisted in D1 (`messages.status`). */
export const MessageStatusSchema = z.enum([
  "received",
  "queued",
  "sent",
  "delivered",
  "read",
  "failed",
  "blocked",
]);
export type MessageStatus = z.infer<typeof MessageStatusSchema>;

/** How an auto-response rule matches an inbound message. */
export const RuleTriggerTypeSchema = z.enum(["keyword", "regex", "any_inbound"]);
export type RuleTriggerType = z.infer<typeof RuleTriggerTypeSchema>;

/** Stable machine-readable error codes returned by the API. */
export const ApiErrorCodeSchema = z.enum([
  "INVALID_REQUEST",
  "UNAUTHENTICATED",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "CONFIG_ERROR",
  "OUTBOUND_PAUSED",
  "RECIPIENT_OPTED_OUT",
  "DAILY_CAP_REACHED",
  "COOLDOWN_ACTIVE",
  "TEMPLATE_NOT_FOUND",
  "TEMPLATE_DISABLED",
  "UPSTREAM_ERROR",
  "SELF_LOCKOUT_PREVENTED",
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

/** Shape of every non-2xx JSON response body. */
export const ApiErrorResponseSchema = z.object({
  error: ApiErrorCodeSchema,
  message: z.string(),
});
export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;

/* -------------------------------------------------------------------------- */
/* Domain entities                                                            */
/* -------------------------------------------------------------------------- */

/**
 * A single ordered body parameter slot on a template. `defaultValue` is used
 * when a rule/request omits the value; `required` flags slots the sender must
 * fill for `POST /api/messages/send` in `template` mode.
 */
export const TemplateBodyParamSchema = z.object({
  key: z.string().min(1),
  label: z.string().optional(),
  defaultValue: z.string().optional(),
  required: z.boolean().optional(),
});
export type TemplateBodyParam = z.infer<typeof TemplateBodyParamSchema>;

/** A locally-managed WhatsApp template definition (`message_templates`). */
export const MessageTemplateSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  languageCode: z.string(),
  category: z.string(),
  bodyParams: z.array(TemplateBodyParamSchema),
  enabled: z.boolean(),
  updatedAt: z.string(),
});
export type MessageTemplate = z.infer<typeof MessageTemplateSchema>;

/**
 * An auto-response rule mapping an inbound trigger to a template
 * (`message_rules`). `paramMapping` maps a template parameter key to either a
 * static value or an inbound placeholder (`{{sender}}`, `{{text}}`,
 * `{{timestamp}}`).
 */
export const MessageRuleSchema = z.object({
  id: z.string(),
  name: z.string(),
  triggerType: RuleTriggerTypeSchema,
  triggerPattern: z.string(),
  templateName: z.string(),
  paramMapping: z.record(z.string()),
  priority: z.number().int(),
  enabled: z.boolean(),
  updatedAt: z.string(),
});
export type MessageRule = z.infer<typeof MessageRuleSchema>;

/** Global messaging controls (`app_settings`, fixed id `'default'`). */
export const AppSettingsSchema = z.object({
  autoReplyEnabled: z.boolean(),
  outboundEnabled: z.boolean(),
  defaultLanguageCode: z.string(),
  defaultCooldownMinutes: z.number().int(),
  dailyOutboundCap: z.number().int(),
  updatedAt: z.string(),
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;

/** A persisted inbound/outbound message or delivery status (`messages`). */
export const MessageRecordSchema = z.object({
  id: z.string(),
  wamid: z.string().nullable(),
  direction: MessageDirectionSchema,
  recipientOrSender: z.string(),
  messageType: MessageTypeSchema,
  templateName: z.string().nullable(),
  payloadJson: z.string(),
  status: MessageStatusSchema,
  errorDetail: z.string().nullable(),
  createdAt: z.string(),
});
export type MessageRecord = z.infer<typeof MessageRecordSchema>;

/* -------------------------------------------------------------------------- */
/* Requests                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Request body for `POST /api/messages/send`. `templateName` is required in
 * `template` mode and `text` is required in `text` mode.
 */
export const SendMessageRequestSchema = z
  .object({
    to: z.string().trim().min(1, "to is required"),
    mode: SendModeSchema.default("template"),
    templateName: z.string().trim().min(1).optional(),
    languageCode: z.string().trim().min(1).optional(),
    parameters: z.array(z.string()).optional(),
    text: z.string().min(1).optional(),
    ignoreCooldown: z.boolean().optional().default(false),
  })
  .superRefine((value, ctx) => {
    if (value.mode === "template" && !value.templateName) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["templateName"],
        message: "templateName is required when mode is 'template'",
      });
    }
    if (value.mode === "text" && !value.text) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["text"],
        message: "text is required when mode is 'text'",
      });
    }
  });
export type SendMessageRequest = z.infer<typeof SendMessageRequestSchema>;

/** Request body for `POST /api/templates` (create or upsert by `name`). */
export const TemplateUpsertRequestSchema = z.object({
  name: z.string().trim().min(1, "name is required"),
  languageCode: z.string().trim().min(1).optional(),
  category: z.string().trim().min(1).optional(),
  bodyParams: z.array(TemplateBodyParamSchema).optional(),
  enabled: z.boolean().optional(),
});
export type TemplateUpsertRequest = z.infer<typeof TemplateUpsertRequestSchema>;

/**
 * Request body for `PATCH /api/templates` (update an existing template by
 * `name`). Shares the upsert shape; the target must already exist.
 */
export const TemplateUpdateRequestSchema = TemplateUpsertRequestSchema;
export type TemplateUpdateRequest = z.infer<typeof TemplateUpdateRequestSchema>;

/** A rule payload accepted by `PATCH /api/settings` (create/update/toggle). */
export const MessageRuleInputSchema = z.object({
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1, "name is required"),
  triggerType: RuleTriggerTypeSchema,
  triggerPattern: z.string().optional().default(""),
  templateName: z.string().trim().min(1, "templateName is required"),
  paramMapping: z.record(z.string()).optional(),
  priority: z.number().int().optional(),
  enabled: z.boolean().optional(),
});
export type MessageRuleInput = z.infer<typeof MessageRuleInputSchema>;

/** Partial update of the global `app_settings` row. */
export const AppSettingsPatchSchema = z.object({
  autoReplyEnabled: z.boolean().optional(),
  outboundEnabled: z.boolean().optional(),
  defaultLanguageCode: z.string().trim().min(1).optional(),
  defaultCooldownMinutes: z.number().int().min(0).optional(),
  dailyOutboundCap: z.number().int().min(0).optional(),
});
export type AppSettingsPatch = z.infer<typeof AppSettingsPatchSchema>;

/**
 * Request body for `PATCH /api/settings`: updates global controls and/or
 * creates/updates/toggles a single auto-response rule.
 */
export const SettingsUpdateRequestSchema = z
  .object({
    settings: AppSettingsPatchSchema.optional(),
    rule: MessageRuleInputSchema.optional(),
  })
  .refine((value) => value.settings !== undefined || value.rule !== undefined, {
    message: "Provide settings and/or a rule to update",
  });
export type SettingsUpdateRequest = z.infer<typeof SettingsUpdateRequestSchema>;

/* -------------------------------------------------------------------------- */
/* Responses                                                                  */
/* -------------------------------------------------------------------------- */

/** `200 OK` body for `POST /api/messages/send`. */
export const SendMessageResponseSchema = z.object({
  ok: z.literal(true),
  message: MessageRecordSchema,
});
export type SendMessageResponse = z.infer<typeof SendMessageResponseSchema>;

/** `200 OK` body for `GET /api/messages`. */
export const MessageListResponseSchema = z.object({
  messages: z.array(MessageRecordSchema),
});
export type MessageListResponse = z.infer<typeof MessageListResponseSchema>;

/** `200 OK` body for `GET /api/templates`. */
export const TemplateListResponseSchema = z.object({
  templates: z.array(MessageTemplateSchema),
});
export type TemplateListResponse = z.infer<typeof TemplateListResponseSchema>;

/** `200 OK` body for `GET /api/settings`. */
export const SettingsResponseSchema = z.object({
  settings: AppSettingsSchema,
  rules: z.array(MessageRuleSchema),
});
export type SettingsResponse = z.infer<typeof SettingsResponseSchema>;

/* -------------------------------------------------------------------------- */
/* WhatsApp webhook payloads                                                  */
/* -------------------------------------------------------------------------- */

/** Inbound `text` payload (`value.messages[].text`). */
export const WhatsAppInboundTextSchema = z.object({ body: z.string() });

/**
 * One inbound message event. Only the fields `coachos` relies on are typed;
 * `passthrough` keeps the full raw payload available for persistence.
 */
export const WhatsAppInboundMessageSchema = z
  .object({
    id: z.string(),
    from: z.string(),
    timestamp: z.string().optional(),
    type: z.string(),
    text: WhatsAppInboundTextSchema.optional(),
  })
  .passthrough();
export type WhatsAppInboundMessage = z.infer<typeof WhatsAppInboundMessageSchema>;

/** One delivery status event (`value.statuses[]`). */
export const WhatsAppStatusSchema = z
  .object({
    id: z.string(),
    status: z.string(),
    timestamp: z.string().optional(),
    recipient_id: z.string().optional(),
    errors: z
      .array(
        z
          .object({
            code: z.number().optional(),
            title: z.string().optional(),
            message: z.string().optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();
export type WhatsAppStatus = z.infer<typeof WhatsAppStatusSchema>;

/** The `value` object inside a webhook `change`. */
export const WhatsAppChangeValueSchema = z
  .object({
    messaging_product: z.string().optional(),
    metadata: z
      .object({
        display_phone_number: z.string().optional(),
        phone_number_id: z.string().optional(),
      })
      .passthrough()
      .optional(),
    contacts: z.array(z.record(z.unknown())).optional(),
    messages: z.array(WhatsAppInboundMessageSchema).optional(),
    statuses: z.array(WhatsAppStatusSchema).optional(),
  })
  .passthrough();
export type WhatsAppChangeValue = z.infer<typeof WhatsAppChangeValueSchema>;

/** The top-level WhatsApp webhook envelope (`POST /api/webhooks/whatsapp`). */
export const WhatsAppWebhookPayloadSchema = z
  .object({
    object: z.string().optional(),
    entry: z
      .array(
        z
          .object({
            id: z.string().optional(),
            changes: z
              .array(
                z
                  .object({
                    field: z.string().optional(),
                    value: WhatsAppChangeValueSchema,
                  })
                  .passthrough(),
              )
              .optional(),
          })
          .passthrough(),
      )
      .default([]),
  })
  .passthrough();
export type WhatsAppWebhookPayload = z.infer<typeof WhatsAppWebhookPayloadSchema>;

/** `200 OK` body returned for every accepted webhook delivery. */
export const WebhookAckSchema = z.object({ ok: z.literal(true) });
export type WebhookAck = z.infer<typeof WebhookAckSchema>;

/* -------------------------------------------------------------------------- */
/* Auth, allowlist & opt-outs                                                 */
/* -------------------------------------------------------------------------- */

/** Supported custom OAuth providers. */
export const OAuthProviderSchema = z.enum(["google", "github"]);
export type OAuthProvider = z.infer<typeof OAuthProviderSchema>;

/** Role assigned to an allowlisted user. */
export const UserRoleSchema = z.enum(["admin", "operator"]);
export type UserRole = z.infer<typeof UserRoleSchema>;

/**
 * One entry in the admin-managed allowlist (`allowed_users`). `email` is always
 * lowercase-normalized; `enabled = false` immediately revokes access.
 */
export const AllowedUserSchema = z.object({
  email: z.string(),
  name: z.string().nullable(),
  role: UserRoleSchema,
  enabled: z.boolean(),
  addedBy: z.string().nullable(),
  lastLoginAt: z.string().nullable(),
  createdAt: z.string(),
});
export type AllowedUser = z.infer<typeof AllowedUserSchema>;

/** A persisted OAuth login session (`user_sessions`). */
export const UserSessionSchema = z.object({
  id: z.string(),
  email: z.string(),
  provider: OAuthProviderSchema,
  expiresAt: z.string(),
  createdAt: z.string(),
});
export type UserSession = z.infer<typeof UserSessionSchema>;

/** The authenticated principal attached to `Astro.locals.user`. */
export const SessionUserSchema = z.object({
  email: z.string(),
  name: z.string().nullable(),
  role: UserRoleSchema,
});
export type SessionUser = z.infer<typeof SessionUserSchema>;

/** A recipient blocked from outbound messaging (`opted_out_contacts`). */
export const OptOutContactSchema = z.object({
  phone: z.string(),
  reason: z.string().nullable(),
  createdAt: z.string(),
});
export type OptOutContact = z.infer<typeof OptOutContactSchema>;

/** Request body for `POST /api/admin/allowlist` (create or upsert). */
export const AllowedListCreateRequestSchema = z.object({
  email: z.string().trim().email("email must be a valid address"),
  name: z.string().trim().min(1).optional(),
  role: UserRoleSchema.optional(),
  enabled: z.boolean().optional(),
});
export type AllowedListCreateRequest = z.infer<
  typeof AllowedListCreateRequestSchema
>;

/** Request body for `PATCH /api/admin/allowlist` (partial update by `email`). */
export const AllowedListUpdateRequestSchema = z.object({
  email: z.string().trim().email("email must be a valid address"),
  role: UserRoleSchema.optional(),
  enabled: z.boolean().optional(),
  name: z.string().trim().min(1).optional(),
});
export type AllowedListUpdateRequest = z.infer<
  typeof AllowedListUpdateRequestSchema
>;

/** Either allowlist mutation payload accepted by the admin API. */
export type AllowedListMutation =
  | AllowedListCreateRequest
  | AllowedListUpdateRequest;

/** Request body for `POST /api/opt-outs`. */
export const OptOutCreateRequestSchema = z.object({
  phone: z.string().trim().min(1, "phone is required"),
  reason: z.string().trim().min(1).optional(),
});
export type OptOutCreateRequest = z.infer<typeof OptOutCreateRequestSchema>;

/** `200 OK` body for `GET /api/admin/allowlist`. */
export const AllowedListResponseSchema = z.object({
  users: z.array(AllowedUserSchema),
});
export type AllowedListResponse = z.infer<typeof AllowedListResponseSchema>;

/** `200 OK` body for `POST` / `PATCH /api/admin/allowlist`. */
export const AllowedListMutationResponseSchema = z.object({
  user: AllowedUserSchema,
});
export type AllowedListMutationResponse = z.infer<
  typeof AllowedListMutationResponseSchema
>;

/** `200 OK` body for `GET /api/opt-outs`. */
export const OptOutListResponseSchema = z.object({
  optOuts: z.array(OptOutContactSchema),
});
export type OptOutListResponse = z.infer<typeof OptOutListResponseSchema>;

/** `200 OK` body for `POST /api/opt-outs`. */
export const OptOutMutationResponseSchema = z.object({
  optOut: OptOutContactSchema,
});
export type OptOutMutationResponse = z.infer<
  typeof OptOutMutationResponseSchema
>;

/** Generic `200 OK` acknowledgement body. */
export const OkResponseSchema = z.object({ ok: z.literal(true) });
export type OkResponse = z.infer<typeof OkResponseSchema>;
