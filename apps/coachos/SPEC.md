# SPEC.md — `coachos`

## 1. Overview
`coachos` is a lightweight WhatsApp Cloud API control app on Cloudflare Workers + D1 that:
1. Receives and verifies WhatsApp webhook events (`GET` challenge + `POST` messages and delivery statuses).
2. Sends outbound WhatsApp messages—primarily **templated messages** (`type: "template"`)—from an API endpoint and web console.
3. Evaluates app-controlled settings and rules to decide when to auto-respond with a template, require manual/explicit send, apply cooldowns/caps, or suppress delivery.

## 2. Data Model (Cloudflare D1)
- `app_settings`:
  - `id` (`TEXT PRIMARY KEY`, fixed `'default'`)
  - `auto_reply_enabled` (`INTEGER NOT NULL DEFAULT 0`) — `1` allows inbound webhooks to trigger matching template auto-responses
  - `outbound_enabled` (`INTEGER NOT NULL DEFAULT 1`) — `0` blocks all outbound sends (`423 OUTBOUND_PAUSED`)
  - `default_language_code` (`TEXT NOT NULL DEFAULT 'en_US'`)
  - `default_cooldown_minutes` (`INTEGER NOT NULL DEFAULT 60`)
  - `daily_outbound_cap` (`INTEGER NOT NULL DEFAULT 200`)
  - `updated_at` (`TEXT NOT NULL`)
- `message_templates`:
  - `id` (`TEXT PRIMARY KEY`)
  - `name` (`TEXT NOT NULL UNIQUE`) — exact approved WhatsApp template name
  - `language_code` (`TEXT NOT NULL DEFAULT 'en_US'`)
  - `category` (`TEXT NOT NULL DEFAULT 'UTILITY'`)
  - `body_params_json` (`TEXT NOT NULL DEFAULT '[]'`) — ordered list of parameter definitions/defaults (`{ key, label, defaultValue, required }`)
  - `enabled` (`INTEGER NOT NULL DEFAULT 1`)
  - `updated_at` (`TEXT NOT NULL`)
- `message_rules`:
  - `id` (`TEXT PRIMARY KEY`)
  - `name` (`TEXT NOT NULL`)
  - `trigger_type` (`TEXT NOT NULL`) — `'keyword'` | `'regex'` | `'any_inbound'`
  - `trigger_pattern` (`TEXT NOT NULL`) — case-insensitive substring or regex pattern (ignored for `'any_inbound'`)
  - `template_name` (`TEXT NOT NULL`) — references an enabled template in `message_templates`
  - `param_mapping_json` (`TEXT NOT NULL DEFAULT '{}'`) — maps template param keys to static values or inbound fields (`{{sender}}`, `{{text}}`, `{{timestamp}}`)
  - `priority` (`INTEGER NOT NULL DEFAULT 100`) — lower runs first
  - `enabled` (`INTEGER NOT NULL DEFAULT 1`)
  - `updated_at` (`TEXT NOT NULL`)
- `messages`:
  - `id` (`TEXT PRIMARY KEY`)
  - `wamid` (`TEXT UNIQUE`)
  - `direction` (`TEXT NOT NULL`) — `'inbound'` | `'outbound'`
  - `recipient_or_sender` (`TEXT NOT NULL`) — E.164 phone number without `+` as sent/received by Graph API
  - `message_type` (`TEXT NOT NULL`) — `'text'` | `'template'` | `'interactive'` | `'other'`
  - `template_name` (`TEXT`)
  - `payload_json` (`TEXT NOT NULL`)
  - `status` (`TEXT NOT NULL`) — `'received'` | `'queued'` | `'sent'` | `'delivered'` | `'read'` | `'failed'` | `'blocked'`
  - `error_detail` (`TEXT`)
  - `created_at` (`TEXT NOT NULL`)
- `opted_out_contacts`:
  - `phone` (`TEXT PRIMARY KEY`)
  - `reason` (`TEXT`)
  - `created_at` (`TEXT NOT NULL`)

## 3. API Contracts

### 3.1 `GET /api/webhooks/whatsapp`
- Query params: `hub.mode`, `hub.verify_token`, `hub.challenge`.
- When `hub.mode === "subscribe"` and `hub.verify_token === env.WHATSAPP_VERIFY_TOKEN`: return `200` `text/plain` with body equal to `hub.challenge`.
- Otherwise: return `403`.

### 3.2 `POST /api/webhooks/whatsapp`
- Headers: require `X-Hub-Signature-256: sha256=<hex>`.
- Compute HMAC-SHA256 of the raw request body using `env.WHATSAPP_APP_SECRET` and compare using constant-time comparison. If missing or invalid, return `401`.
- Parse JSON payload and extract `entry[].changes[].value.messages[]` and `entry[].changes[].value.statuses[]`.
- Deduplicate by `wamid` (`INSERT OR IGNORE` semantics); return `200` `{ "ok": true }` promptly.
- For each new inbound message:
  1. Persist row in `messages` (`direction = 'inbound'`, `status = 'received'`).
  2. If `app_settings.auto_reply_enabled === 1` and `app_settings.outbound_enabled === 1`, find the highest-priority enabled rule in `message_rules` matching the message.
  3. If matched and not blocked by opt-out, cooldown, or daily cap: build template parameters, call WhatsApp Cloud API to send the template message, and record the outbound row in `messages`.

### 3.3 `POST /api/messages/send`
- Request JSON (`SendMessageRequestSchema`):
  - `to` (`string`, E.164 digits or `+E.164`, normalized to digits only)
  - `mode`: `'template'` (default) | `'text'`
  - `templateName` (`string`, required when `mode === 'template'`)
  - `languageCode` (`string`, optional; falls back to template's `language_code` then `app_settings.default_language_code`)
  - `parameters` (`string[]`, optional ordered body parameters)
  - `text` (`string`, required when `mode === 'text'`)
  - `ignoreCooldown` (`boolean`, optional, default `false`)
- Enforcement checks (in order):
  1. Reject if `app_settings.outbound_enabled === 0` (`423 OUTBOUND_PAUSED`).
  2. Reject if `to` is in `opted_out_contacts` (`409 RECIPIENT_OPTED_OUT`).
  3. Reject if rolling 24h outbound count >= `app_settings.daily_outbound_cap` (`429 DAILY_CAP_REACHED`).
  4. Unless `ignoreCooldown === true`, reject if an outbound message to `to` occurred within `default_cooldown_minutes` (`429 COOLDOWN_ACTIVE`).
  5. For `mode === 'template'`, verify `templateName` exists and is `enabled === 1` in `message_templates` (`404 TEMPLATE_NOT_FOUND` or `409 TEMPLATE_DISABLED`), and validate required parameter count.
- Calls Graph API `POST https://graph.facebook.com/{apiVersion}/{phoneNumberId}/messages` with `Authorization: Bearer {WHATSAPP_ACCESS_TOKEN}`.
- Persists outbound result in `messages` and returns `200` (or upstream error status `502` with structured error code if Graph API fails).

### 3.4 `GET /api/messages`
- Query: optional `limit` (default `50`, max `200`), optional `phone`.
- Returns `{ messages: MessageRecord[] }` ordered newest first.

### 3.5 `GET /api/templates` & `POST /api/templates`
- `GET`: returns `{ templates: MessageTemplate[] }`.
- `POST`: creates or upserts a template config (`name`, `languageCode`, `category`, `bodyParams`, `enabled`).

### 3.6 `GET /api/settings` & `PATCH /api/settings`
- `GET`: returns `{ settings: AppSettings, rules: MessageRule[] }`.
- `PATCH`: updates `app_settings` fields and/or creates/updates/toggles a `MessageRule`.

## 4. Web Console (`src/pages/index.astro`)
- Displays current status of settings (`outbound_enabled`, `auto_reply_enabled`, `daily_outbound_cap`, `default_cooldown_minutes`) with instant toggles/save actions.
- Provides a **Template & Rule Manager** to add/edit templates (name, language code, parameters) and auto-response rules (trigger type, pattern, target template, enabled toggle).
- Provides an **Outbound Sender** form to send a template message (selecting a configured template + filling parameters) or test text message to a target number.
- Displays a live-refreshable **Message Log** showing inbound messages, auto-replies/outbound sends, statuses, and error details.

## 5. Acceptance Criteria
1. `GET /api/webhooks/whatsapp` with matching `hub.verify_token` returns `200` and the exact `hub.challenge` string.
2. `POST /api/webhooks/whatsapp` with an invalid or missing `X-Hub-Signature-256` returns `401` and writes nothing to D1; a valid signature persists the inbound message and returns `200`.
3. Disabling a template or setting `outbound_enabled = 0` prevents `POST /api/messages/send` from calling the WhatsApp Graph API and returns a clear error response.
4. Enabling `auto_reply_enabled` with a matching rule triggers a template send on inbound message and logs both inbound and outbound records in D1.
5. `pnpm --filter coachos astro check`, `pnpm --filter coachos test`, and `pnpm --filter coachos build` pass without errors.