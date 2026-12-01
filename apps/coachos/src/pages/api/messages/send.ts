import type { APIContext, APIRoute } from "astro";
import { env } from "cloudflare:workers";
import {
  SendMessageRequestSchema,
  type MessageRecord,
  type MessageTemplate,
} from "@repo/coachos-schemas";
import {
  countOutboundSince,
  getAppSettings,
  getTemplateByName,
  insertMessage,
  isOptedOut,
  lastOutboundAt,
  type InsertMessageInput,
} from "../../../lib/db";
import { errorResponse, jsonResponse } from "../../../lib/http";
import { isWithinCooldown, type MessagingControls } from "../../../lib/rules";
import {
  createWhatsAppClient,
  normalizePhoneNumber,
  WhatsAppError,
  type SendResult,
  type SendTemplateInput,
  type SendTextInput,
} from "../../../lib/whatsapp";

export const prerender = false;

/** Rolling window for the daily outbound cap. */
const DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Persistence operations the send handler needs (injectable for tests). */
export interface SendStore {
  getSettings(): Promise<MessagingControls>;
  isOptedOut(phone: string): Promise<boolean>;
  countOutboundSince(iso: string): Promise<number>;
  lastOutboundAt(phone: string): Promise<string | null>;
  getTemplateByName(name: string): Promise<MessageTemplate | null>;
  insertMessage(input: InsertMessageInput): Promise<boolean>;
}

/** WhatsApp sender used by the send route. */
export interface SendSender {
  sendTemplateMessage(input: SendTemplateInput): Promise<SendResult>;
  sendTextMessage(input: SendTextInput): Promise<SendResult>;
}

export interface SendDependencies {
  now?: () => Date;
  store?: SendStore;
  /** Absent when the WhatsApp credentials are not configured. */
  sender?: SendSender;
}

/** Adapt a `D1Database` to the {@link SendStore} interface. */
export function createD1SendStore(db: D1Database): SendStore {
  return {
    getSettings: () => getAppSettings(db),
    isOptedOut: (phone) => isOptedOut(db, phone),
    countOutboundSince: (iso) => countOutboundSince(db, iso),
    lastOutboundAt: (phone) => lastOutboundAt(db, phone),
    getTemplateByName: (name) => getTemplateByName(db, name),
    insertMessage: (input) => insertMessage(db, input),
  };
}

/** Build the WhatsApp sender, or `undefined` when credentials are missing. */
export function createSendSender(
  bindings: Cloudflare.Env,
): SendSender | undefined {
  if (!bindings.WHATSAPP_ACCESS_TOKEN || !bindings.WHATSAPP_PHONE_NUMBER_ID) {
    return undefined;
  }
  return createWhatsAppClient({
    accessToken: bindings.WHATSAPP_ACCESS_TOKEN,
    phoneNumberId: bindings.WHATSAPP_PHONE_NUMBER_ID,
    apiVersion: bindings.WHATSAPP_API_VERSION,
  });
}

/**
 * Fill ordered body parameters for a template: supplied values first, then the
 * slot's declared default, then an empty string.
 */
function resolveTemplateParameters(
  template: MessageTemplate,
  provided: readonly string[],
): string[] {
  return template.bodyParams.map(
    (param, index) => provided[index] ?? param.defaultValue ?? "",
  );
}

/** Count the template slots a caller must supply (required, no default). */
function requiredParameterCount(template: MessageTemplate): number {
  return template.bodyParams.filter(
    (param) => param.required === true && param.defaultValue === undefined,
  ).length;
}

/**
 * `POST /api/messages/send` — validate and enforce app-level controls, send via
 * the WhatsApp Cloud API, and record the outbound attempt. Returns the recorded
 * message on success, or a structured error response.
 */
export async function handleSendMessage(
  context: Pick<APIContext, "request">,
  dependencies: SendDependencies = {},
): Promise<Response> {
  const store = dependencies.store;
  const sender = dependencies.sender;
  if (!store) {
    return errorResponse(503, "CONFIG_ERROR", "Message storage is not configured.");
  }
  if (!sender) {
    return errorResponse(503, "CONFIG_ERROR", "WhatsApp API is not configured.");
  }

  let json: unknown;
  try {
    json = await context.request.json();
  } catch {
    return errorResponse(400, "INVALID_REQUEST", "Body must be valid JSON.");
  }

  const parsed = SendMessageRequestSchema.safeParse(json);
  if (!parsed.success) {
    return errorResponse(
      400,
      "INVALID_REQUEST",
      parsed.error.issues[0]?.message ?? "Invalid send request.",
    );
  }
  const request = parsed.data;
  const to = normalizePhoneNumber(request.to);
  if (to === "") {
    return errorResponse(400, "INVALID_REQUEST", "Recipient number is invalid.");
  }

  const now = dependencies.now ? dependencies.now() : new Date();

  // 1. Global outbound toggle.
  const settings = await store.getSettings();
  if (!settings.outboundEnabled) {
    return errorResponse(
      423,
      "OUTBOUND_PAUSED",
      "Outbound messaging is currently paused.",
    );
  }

  // 2. Recipient opt-out.
  if (await store.isOptedOut(to)) {
    return errorResponse(
      409,
      "RECIPIENT_OPTED_OUT",
      "This recipient has opted out of messages.",
    );
  }

  // 3. Rolling daily cap.
  const dailyCount = await store.countOutboundSince(
    new Date(now.getTime() - DAILY_WINDOW_MS).toISOString(),
  );
  if (settings.dailyOutboundCap > 0 && dailyCount >= settings.dailyOutboundCap) {
    return errorResponse(
      429,
      "DAILY_CAP_REACHED",
      "The daily outbound cap has been reached.",
    );
  }

  // 4. Per-recipient cooldown.
  if (!request.ignoreCooldown) {
    const lastAt = await store.lastOutboundAt(to);
    if (isWithinCooldown(lastAt, settings.defaultCooldownMinutes, now)) {
      return errorResponse(
        429,
        "COOLDOWN_ACTIVE",
        "A message was sent to this recipient too recently.",
      );
    }
  }

  // 5. Template existence/enabled/parameter checks.
  let template: MessageTemplate | null = null;
  if (request.mode === "template" && request.templateName) {
    template = await store.getTemplateByName(request.templateName);
    if (!template) {
      return errorResponse(
        404,
        "TEMPLATE_NOT_FOUND",
        `Template "${request.templateName}" is not configured.`,
      );
    }
    if (!template.enabled) {
      return errorResponse(
        409,
        "TEMPLATE_DISABLED",
        `Template "${template.name}" is disabled.`,
      );
    }
    const required = requiredParameterCount(template);
    const provided = request.parameters ?? [];
    if (provided.length < required) {
      return errorResponse(
        400,
        "INVALID_REQUEST",
        `Template "${template.name}" requires at least ${required} parameter(s).`,
      );
    }
  }

  let result: SendResult;
  const messageType = request.mode === "template" ? "template" : "text";
  try {
    if (request.mode === "template" && template) {
      result = await sender.sendTemplateMessage({
        to,
        templateName: template.name,
        languageCode:
          request.languageCode ??
          template.languageCode ??
          settings.defaultLanguageCode,
        bodyParameters: resolveTemplateParameters(
          template,
          request.parameters ?? [],
        ),
      });
    } else {
      result = await sender.sendTextMessage({ to, text: request.text ?? "" });
    }
  } catch (error) {
    const detail =
      error instanceof Error ? error.message : "Unknown WhatsApp API error.";
    await store.insertMessage({
      direction: "outbound",
      recipientOrSender: to,
      messageType,
      templateName: template?.name ?? null,
      payload: {
        error: detail,
        code: error instanceof WhatsAppError ? error.code : undefined,
      },
      status: "failed",
      errorDetail: detail,
      createdAt: now.toISOString(),
    });
    return errorResponse(502, "UPSTREAM_ERROR", detail);
  }

  const createdAt = now.toISOString();
  const id = crypto.randomUUID();
  const record: InsertMessageInput = {
    id,
    wamid: result.wamid,
    direction: "outbound",
    recipientOrSender: to,
    messageType,
    templateName: template?.name ?? null,
    payload: result.raw,
    status: result.status,
    createdAt,
  };
  await store.insertMessage(record);

  const message: MessageRecord = {
    id,
    wamid: result.wamid,
    direction: "outbound",
    recipientOrSender: to,
    messageType,
    templateName: template?.name ?? null,
    payloadJson: JSON.stringify(result.raw ?? null),
    status: result.status,
    errorDetail: null,
    createdAt,
  };

  return jsonResponse({ ok: true, message });
}

/** Production route: enforces controls and sends via the Cloud API. */
export const POST: APIRoute = (context) =>
  handleSendMessage(context, {
    store: createD1SendStore(env.DB),
    sender: createSendSender(env),
  });
