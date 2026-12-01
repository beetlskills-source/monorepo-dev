/**
 * WhatsApp Cloud API client + webhook signature verification.
 *
 * Kept free of Astro/Worker APIs so the request shape and the HMAC check are
 * deterministic and unit-testable. The caller supplies the access token, phone
 * number id, and API version (all read from `env` on the server); secrets are
 * never logged.
 *
 * Docs: send with `POST https://graph.facebook.com/{version}/{phone_number_id}
 * /messages`; inbound webhooks are signed with HMAC-SHA256 of the raw body in
 * the `X-Hub-Signature-256` header.
 */

import type { MessageType } from "@repo/coachos-schemas";

/** Header WhatsApp uses for the HMAC-SHA256 webhook signature. */
export const WHATSAPP_SIGNATURE_HEADER = "x-hub-signature-256";

/** Default Graph API version when `WHATSAPP_API_VERSION` is unset. */
export const DEFAULT_WHATSAPP_API_VERSION = "v22.0";

/** Abort a hung Graph API call after this many milliseconds. */
export const DEFAULT_WHATSAPP_TIMEOUT_MS = 15_000;

const GRAPH_BASE_URL = "https://graph.facebook.com";

/** Raised when the Graph API is unreachable or returns an unusable response. */
export class WhatsAppError extends Error {
  /** HTTP status from the Graph API, when the failure was an HTTP response. */
  readonly status?: number;
  /** WhatsApp error `code` from the Graph API error body, when present. */
  readonly code?: number;

  constructor(message: string, options: { status?: number; code?: number } = {}) {
    super(message);
    this.name = "WhatsAppError";
    this.status = options.status;
    this.code = options.code;
  }
}

export interface WhatsAppClientConfig {
  /** Long-lived access token (`WHATSAPP_ACCESS_TOKEN`). */
  accessToken: string;
  /** Sending phone number id (`WHATSAPP_PHONE_NUMBER_ID`). */
  phoneNumberId: string;
  /** Graph API version, e.g. `v22.0`; defaults to `v22.0`. */
  apiVersion?: string;
  /** Injectable fetch implementation, mainly for tests. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface SendTemplateInput {
  /** Recipient in digits-only E.164 form. */
  to: string;
  /** Exact approved WhatsApp template name. */
  templateName: string;
  /** BCP-47-ish language code, e.g. `en_US`. */
  languageCode: string;
  /** Ordered body parameter values (`{{1}}`, `{{2}}`, ...). */
  bodyParameters?: readonly string[];
  /** Ordered header parameter values (only for templates with a header). */
  headerParameters?: readonly string[];
}

export interface SendTextInput {
  to: string;
  text: string;
  /** Render link previews in the recipient's client. */
  previewUrl?: boolean;
}

/** Result of an accepted send; `status` is the local lifecycle status to store. */
export interface SendResult {
  /** Returned `wamid.*` message id, or `null` when the response omitted it. */
  wamid: string | null;
  /** Always `"sent"` for an accepted send (Graph returns no status). */
  status: "sent";
  /** The parsed Graph API response body. */
  raw: unknown;
}

/**
 * Reduce any phone input (`+65 9123 4567`, `65-9123-4567`) to the digits-only
 * form WhatsApp uses as `wa_id` / `recipient_id`.
 */
export function normalizePhoneNumber(value: string): string {
  return value.replace(/\D+/g, "");
}

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** HMAC-SHA256 of `message` keyed by `secret`, as lowercase hex. */
async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message),
  );
  return toHex(new Uint8Array(signature));
}

/** Length-independent, constant-time comparison of two hex digests. */
function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Verify the `X-Hub-Signature-256` header (`sha256=<hex>`) against the HMAC of
 * the exact raw request body. Returns `false` (never throws) for a missing
 * secret/header, a malformed value, or a digest that does not match.
 */
export async function verifyWebhookSignature(
  appSecret: string | undefined,
  rawBody: string,
  signature: string | null | undefined,
): Promise<boolean> {
  if (!appSecret || typeof signature !== "string" || signature.trim() === "") {
    return false;
  }
  const value = signature.trim().toLowerCase();
  const provided = value.startsWith("sha256=") ? value.slice(7) : value;
  if (provided === "") return false;
  const expected = await hmacSha256Hex(appSecret, rawBody);
  return timingSafeEqualHex(expected, provided);
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

/** Pull a `wamid.*` id out of an accepted Graph API send response. */
function extractWamid(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const messages = (payload as Record<string, unknown>).messages;
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const first = messages[0];
  if (typeof first !== "object" || first === null) return null;
  const id = (first as Record<string, unknown>).id;
  return typeof id === "string" && id !== "" ? id : null;
}

/** Build the Graph API error message from a parsed error body. */
function graphErrorMessage(payload: unknown, status: number): string {
  if (typeof payload === "object" && payload !== null) {
    const error = (payload as Record<string, unknown>).error;
    if (typeof error === "object" && error !== null) {
      const message = (error as Record<string, unknown>).message;
      if (typeof message === "string" && message !== "") return message;
    }
  }
  return `WhatsApp Graph API responded with status ${status}`;
}

/** Extract the WhatsApp error `code` from a parsed error body. */
function graphErrorCode(payload: unknown): number | undefined {
  if (typeof payload === "object" && payload !== null) {
    const error = (payload as Record<string, unknown>).error;
    if (typeof error === "object" && error !== null) {
      const code = (error as Record<string, unknown>).code;
      if (typeof code === "number") return code;
    }
  }
  return undefined;
}

export interface WhatsAppClient {
  sendTemplateMessage(input: SendTemplateInput): Promise<SendResult>;
  sendTextMessage(input: SendTextInput): Promise<SendResult>;
  /** The Graph API endpoint this client posts to (exposed for diagnostics). */
  readonly endpoint: string;
}

/**
 * Create an injectable WhatsApp Cloud API client. The client never reads env
 * itself; the access token, phone number id, and API version are passed in.
 */
export function createWhatsAppClient(
  config: WhatsAppClientConfig,
): WhatsAppClient {
  const {
    fetchImpl = fetch,
    timeoutMs = DEFAULT_WHATSAPP_TIMEOUT_MS,
    apiVersion = DEFAULT_WHATSAPP_API_VERSION,
  } = config;
  const endpoint = `${GRAPH_BASE_URL}/${trimTrailingSlash(apiVersion)}/${encodeURIComponent(
    config.phoneNumberId,
  )}/messages`;

  async function post(body: Record<string, unknown>): Promise<SendResult> {
    let response: Response;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new WhatsAppError(
        `Could not reach the WhatsApp Graph API: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      throw new WhatsAppError(graphErrorMessage(parsed, response.status), {
        status: response.status,
        code: graphErrorCode(parsed),
      });
    }

    return {
      wamid: extractWamid(parsed),
      status: "sent",
      raw: parsed,
    };
  }

  return {
    endpoint,
    async sendTemplateMessage(input: SendTemplateInput): Promise<SendResult> {
      const to = normalizePhoneNumber(input.to);
      const components: Array<Record<string, unknown>> = [];
      if (input.headerParameters && input.headerParameters.length > 0) {
        components.push({
          type: "header",
          parameters: input.headerParameters.map((value) => ({
            type: "text",
            text: value,
          })),
        });
      }
      if (input.bodyParameters && input.bodyParameters.length > 0) {
        components.push({
          type: "body",
          parameters: input.bodyParameters.map((value) => ({
            type: "text",
            text: value,
          })),
        });
      }

      const template: Record<string, unknown> = {
        name: input.templateName,
        language: { code: input.languageCode },
      };
      if (components.length > 0) template.components = components;

      return post({
        messaging_product: "whatsapp",
        to,
        type: "template",
        template,
      });
    },

    async sendTextMessage(input: SendTextInput): Promise<SendResult> {
      return post({
        messaging_product: "whatsapp",
        to: normalizePhoneNumber(input.to),
        type: "text",
        text: {
          body: input.text,
          preview_url: input.previewUrl ?? false,
        },
      });
    },
  };
}

/**
 * Map a WhatsApp inbound message `type` value to the persisted
 * `messages.message_type` enum.
 */
export function mapInboundMessageType(type: string): MessageType {
  switch (type) {
    case "text":
      return "text";
    case "template":
      return "template";
    case "interactive":
    case "button":
    case "list_reply":
    case "button_reply":
      return "interactive";
    default:
      return "other";
  }
}
