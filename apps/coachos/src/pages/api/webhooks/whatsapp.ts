import type { APIContext, APIRoute } from "astro";
import { env } from "cloudflare:workers";
import {
  WhatsAppWebhookPayloadSchema,
  type MessageRule,
  type MessageStatus,
  type MessageTemplate,
  type WhatsAppInboundMessage,
  type WhatsAppStatus,
} from "@repo/coachos-schemas";
import {
  countOutboundSince,
  getAppSettings,
  insertMessage,
  isOptedOut,
  lastOutboundAt,
  listRules,
  listTemplates,
  recordWebhookEvent,
  updateMessageStatusByWamid,
  type InsertMessageInput,
} from "../../../lib/db";
import { errorResponse, jsonResponse } from "../../../lib/http";
import {
  evaluateAutoReply,
  type MessagingControls,
  type RuleContext,
} from "../../../lib/rules";
import {
  createWhatsAppClient,
  mapInboundMessageType,
  normalizePhoneNumber,
  verifyWebhookSignature,
  WHATSAPP_SIGNATURE_HEADER,
  type SendTemplateInput,
  type SendResult,
} from "../../../lib/whatsapp";

export const prerender = false;

/** Rolling window for the daily outbound cap. */
const DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Persistence operations the webhook handler needs (injectable for tests). */
export interface WebhookStore {
  recordEvent(id: string, kind: string): Promise<boolean>;
  insertMessage(input: InsertMessageInput): Promise<boolean>;
  updateMessageStatusByWamid(
    wamid: string,
    status: MessageStatus,
    errorDetail: string | null,
  ): Promise<void>;
  getSettings(): Promise<MessagingControls>;
  listRules(): Promise<MessageRule[]>;
  listTemplates(): Promise<MessageTemplate[]>;
  isOptedOut(phone: string): Promise<boolean>;
  lastOutboundAt(phone: string): Promise<string | null>;
  countOutboundSince(iso: string): Promise<number>;
}

/** Template sender used for auto-replies. */
export interface WebhookSender {
  sendTemplateMessage(input: SendTemplateInput): Promise<SendResult>;
}

export interface WebhookDependencies {
  /** App secret used to verify `X-Hub-Signature-256` (`WHATSAPP_APP_SECRET`). */
  appSecret?: string;
  /** Injectable clock, mainly for tests. */
  now?: () => Date;
  store?: WebhookStore;
  /** Absent when the WhatsApp credentials are not configured. */
  sender?: WebhookSender;
}

/** Adapt a `D1Database` to the {@link WebhookStore} interface. */
export function createD1WebhookStore(db: D1Database): WebhookStore {
  return {
    recordEvent: (id, kind) => recordWebhookEvent(db, id, kind),
    insertMessage: (input) => insertMessage(db, input),
    updateMessageStatusByWamid: (wamid, status, errorDetail) =>
      updateMessageStatusByWamid(db, wamid, status, errorDetail),
    getSettings: () => getAppSettings(db),
    listRules: () => listRules(db),
    listTemplates: () => listTemplates(db),
    isOptedOut: (phone) => isOptedOut(db, phone),
    lastOutboundAt: (phone) => lastOutboundAt(db, phone),
    countOutboundSince: (iso) => countOutboundSince(db, iso),
  };
}

/** Build the WhatsApp sender, or `undefined` when credentials are missing. */
export function createWebhookSender(
  bindings: Cloudflare.Env,
): WebhookSender | undefined {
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
 * `GET /api/webhooks/whatsapp` — the Meta subscription handshake. Returns the
 * exact `hub.challenge` (text/plain, 200) when `hub.mode === "subscribe"` and
 * `hub.verify_token` matches `WHATSAPP_VERIFY_TOKEN`; `403` otherwise.
 */
export function handleWebhookVerification(
  context: Pick<APIContext, "request">,
  verifyToken: string | undefined,
): Response {
  const params = new URL(context.request.url).searchParams;
  const mode = params.get("hub.mode");
  const token = params.get("hub.verify_token");
  const challenge = params.get("hub.challenge");

  if (
    verifyToken &&
    mode === "subscribe" &&
    token === verifyToken &&
    challenge !== null
  ) {
    return new Response(challenge, {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  return new Response("Forbidden", { status: 403 });
}

/** Extract a human-readable error detail from a WhatsApp status event. */
function statusErrorDetail(status: WhatsAppStatus): string | null {
  const first = status.errors?.[0];
  if (!first) return null;
  return first.message ?? first.title ?? (first.code ? String(first.code) : null);
}

/**
 * Process one inbound message: persist it, then (when enabled and permitted)
 * auto-respond with the matched template and record the outbound row.
 */
async function processInboundMessage(
  message: WhatsAppInboundMessage,
  store: WebhookStore,
  sender: WebhookSender | undefined,
  now: Date,
): Promise<void> {
  const sender_ = normalizePhoneNumber(message.from);
  const text = message.text?.body ?? "";
  const timestamp = message.timestamp ?? now.toISOString();

  // Dedupe independently of the message row so a re-delivery is skipped even
  // before the insert runs.
  const isNew = await store.recordEvent(message.id, "message");
  if (!isNew) return;

  await store.insertMessage({
    wamid: message.id,
    direction: "inbound",
    recipientOrSender: sender_,
    messageType: mapInboundMessageType(message.type),
    templateName: null,
    payload: message,
    status: "received",
    createdAt: now.toISOString(),
  });

  if (!sender) return;

  const settings = await store.getSettings();
  if (!settings.autoReplyEnabled || !settings.outboundEnabled) return;

  const [rules, templates, optedOut, lastAt, count] = await Promise.all([
    store.listRules(),
    store.listTemplates(),
    store.isOptedOut(sender_),
    store.lastOutboundAt(sender_),
    store.countOutboundSince(
      new Date(now.getTime() - DAILY_WINDOW_MS).toISOString(),
    ),
  ]);

  const context: RuleContext = { sender: sender_, text, timestamp };
  const decision = evaluateAutoReply({
    settings,
    rules,
    resolveTemplate: (name) => templates.find((t) => t.name === name) ?? null,
    optedOut,
    lastOutboundAt: lastAt,
    dailyOutboundCount: count,
    context,
    now,
  });

  if (!decision.send) return;

  try {
    const result = await sender.sendTemplateMessage({
      to: sender_,
      templateName: decision.template.name,
      languageCode: decision.languageCode,
      bodyParameters: decision.parameters,
    });
    await store.insertMessage({
      wamid: result.wamid,
      direction: "outbound",
      recipientOrSender: sender_,
      messageType: "template",
      templateName: decision.template.name,
      payload: result.raw,
      status: result.status,
      createdAt: now.toISOString(),
    });
  } catch (error) {
    await store.insertMessage({
      direction: "outbound",
      recipientOrSender: sender_,
      messageType: "template",
      templateName: decision.template.name,
      payload: { error: error instanceof Error ? error.message : String(error) },
      status: "failed",
      errorDetail: error instanceof Error ? error.message : String(error),
      createdAt: now.toISOString(),
    });
  }
}

/**
 * `POST /api/webhooks/whatsapp` — verify the HMAC signature over the raw body
 * (401 on failure, writing nothing), dedupe, persist inbound messages/status
 * events, and evaluate auto-response rules. Always returns `200 { ok: true }`
 * for an accepted delivery so Meta does not retry.
 */
export async function handleWhatsAppWebhook(
  context: Pick<APIContext, "request">,
  dependencies: WebhookDependencies = {},
): Promise<Response> {
  const rawBody = await context.request.text();
  const signature = context.request.headers.get(WHATSAPP_SIGNATURE_HEADER);
  const valid = await verifyWebhookSignature(
    dependencies.appSecret,
    rawBody,
    signature,
  );
  if (!valid) {
    return errorResponse(401, "UNAUTHENTICATED", "Invalid webhook signature.");
  }

  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return errorResponse(400, "INVALID_REQUEST", "Webhook body must be JSON.");
  }

  const parsed = WhatsAppWebhookPayloadSchema.safeParse(json);
  if (!parsed.success) {
    return errorResponse(400, "INVALID_REQUEST", "Unrecognized webhook payload.");
  }

  const store = dependencies.store;
  if (!store) {
    return errorResponse(503, "CONFIG_ERROR", "Webhook storage is not configured.");
  }

  const now = dependencies.now ? dependencies.now() : new Date();

  for (const entry of parsed.data.entry) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      for (const message of value.messages ?? []) {
        await processInboundMessage(message, store, dependencies.sender, now);
      }
      for (const status of value.statuses ?? []) {
        const isNew = await store.recordEvent(
          `${status.id}:${status.status}`,
          "status",
        );
        if (!isNew) continue;
        await store.updateMessageStatusByWamid(
          status.id,
          status.status as MessageStatus,
          statusErrorDetail(status),
        );
      }
    }
  }

  return jsonResponse({ ok: true });
}

/** Production `GET`: verifies against `WHATSAPP_VERIFY_TOKEN`. */
export const GET: APIRoute = (context) =>
  handleWebhookVerification(context, env.WHATSAPP_VERIFY_TOKEN);

/** Production `POST`: verifies with `WHATSAPP_APP_SECRET`, persists into D1. */
export const POST: APIRoute = (context) =>
  handleWhatsAppWebhook(context, {
    appSecret: env.WHATSAPP_APP_SECRET,
    store: createD1WebhookStore(env.DB),
    sender: createWebhookSender(env),
  });
