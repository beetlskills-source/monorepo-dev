/// <reference types="astro/client" />
/// <reference types="@cloudflare/workers-types" />

/**
 * Server-only bindings exposed on `env` (imported from `cloudflare:workers`).
 * The WhatsApp secrets must never reach the client bundle or be logged. When a
 * required secret is missing the affected route reports a configuration error
 * instead of leaking details.
 */
declare namespace Cloudflare {
  interface Env {
    /** D1 database holding the coachos settings/templates/rules/messages. */
    DB: D1Database;

    /** Long-lived WhatsApp Cloud API access token (`Authorization: Bearer`). */
    WHATSAPP_ACCESS_TOKEN?: string;
    /** Sending phone number id used in the Graph API messages path. */
    WHATSAPP_PHONE_NUMBER_ID?: string;
    /** WhatsApp Business Account id (metadata; not required to send). */
    WHATSAPP_BUSINESS_ACCOUNT_ID?: string;
    /** Token echoed back by the `GET` webhook verification handshake. */
    WHATSAPP_VERIFY_TOKEN?: string;
    /** App secret used to verify the `X-Hub-Signature-256` webhook HMAC. */
    WHATSAPP_APP_SECRET?: string;
    /** Graph API version, e.g. `v22.0`. Defaults to `v22.0` when unset. */
    WHATSAPP_API_VERSION?: string;
  }
}
