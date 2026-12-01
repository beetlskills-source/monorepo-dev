# AGENTS.md — `coachos`

## Mission
Build and maintain `apps/coachos`: a Cloudflare Worker + Astro web app and WhatsApp Cloud API messaging service for sending outbound messages and receiving/responding to inbound WhatsApp messages using approved templates and dynamic/controlled message settings managed by the app.

## Source of Truth
- Functional requirements, contracts, and acceptance criteria: `SPEC.md`
- Request/response runtime validation and shared types: `@repo/coachos-schemas` (`packages/domains/coachos/schemas`)
- WhatsApp Cloud API client & webhook verification: `src/lib/whatsapp.ts`
- Template & message rule/settings store (D1): `src/lib/message-rules.ts` and `src/lib/templates.ts`
- Do not invent undocumented endpoints, environment variables, database columns, or response fields. Update `SPEC.md` and schemas first if a contract changes.

## Core Messaging Pipeline
1. **Inbound Webhook (`GET /api/webhooks/whatsapp` & `POST /api/webhooks/whatsapp`):**
   - `GET`: Validate `hub.mode === "subscribe"` and `hub.verify_token === env.WHATSAPP_VERIFY_TOKEN`, returning plain-text `hub.challenge` with HTTP `200`; return `403` on mismatch.
   - `POST`: Verify `X-Hub-Signature-256` HMAC-SHA256 using `env.WHATSAPP_APP_SECRET` against the raw request body. Reject invalid signatures with `401`. Deduplicate by `message.id` (`wamid.*`) in D1 (`webhook_events` / `messages`), persist inbound message/status events, and evaluate automated template/auto-reply rules.
2. **Outbound Send (`POST /api/messages/send`):**
   - Validate payload with `@repo/coachos-schemas`.
   - Enforce app-level controls (`app_settings` + per-template/recipient rules): active mode (`auto` | `approval_required` | `paused`), quiet hours / cooldown window, recipient allowlist/opt-out check, and template/parameter rules.
   - Send via WhatsApp Cloud API (`POST https://graph.facebook.com/{WHATSAPP_API_VERSION}/{PHONE_NUMBER_ID}/messages`) using `type: "template"` (approved WhatsApp template name, language code, and ordered body/header components) or allowed `type: "text"` (within active 24h customer-service window when permitted by policy).
   - Record outbound attempt, status, and returned `wamid` in D1 (`messages` / `outbound_audit`).

## Template & Message Controls
- **Template Registry & App Controls (`app_settings`, `message_templates`, `message_rules`):**
  - The app manages local template metadata, allowed variable slots/defaults, auto-reply trigger rules (keyword/intent/event match -> mapped template), and global/per-rule dispatch controls (`enabled`, `autoRespond`, `dailyCap`, `cooldownMinutes`, `defaultLanguage`).
  - WhatsApp template approval still happens in Meta WhatsApp Manager; `coachos` controls *which* template is selected, *how* parameters are populated, and *whether* a message is sent automatically, queued for review, or blocked.

## Stack & Runtime Constraints
- Monorepo package manager: `pnpm` (never `npm` or `npx` for workspace commands).
- Framework & adapter: Astro with `@astrojs/cloudflare` running on `workerd` and Cloudflare D1.
- Secrets & config: `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_BUSINESS_ACCOUNT_ID`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_API_VERSION` (default e.g. `v22.0`), and any admin/API auth secret must only be read on the server/Worker side (`cloudflare:workers` `env` / runtime context), never exposed to client scripts or public Astro pages.
- TypeScript: strict mode; no `any` unless justified and isolated at external boundaries.
- Match the Astro + Cloudflare Workers setup, script names, and config conventions in the monorepo (`package.json`, `astro.config.mjs`, `wrangler.jsonc`, `tsconfig.json`).

## Commands (Run From Monorepo Root)
- Typecheck & Astro checks: `pnpm --filter coachos astro check`
- Unit / integration tests: `pnpm --filter coachos test`
- Build for Cloudflare: `pnpm --filter coachos build`
- Local `workerd` runtime test: `pnpm --filter coachos local`

## Agent Execution Loop
1. Read `SPEC.md` and `@repo/coachos-schemas`.
2. Make minimal, scoped edits to fulfill one requirement or test case at a time.
3. Run typecheck, unit tests, and `build` after changes; fix failures before moving on.
4. During refactoring, preserve external behavior and contracts unless `SPEC.md` is updated first.
5. Summarize files changed, commands run, and any remaining assumptions or edge cases.

## Non-Goals (Current Scope)
- Third-party BSP/Coexistence mobile app sync or multi-tenant billing/credit ledgers.
- Complex multi-agent workflows or heavy external vector/LLM orchestration before basic template send/receive and rule controls work end-to-end.

## Project Structure
Shared, framework-agnostic domain code lives in workspace packages; app-specific code stays under `apps/coachos`.
- `@repo/coachos-schemas` (`packages/domains/coachos/schemas`) — Zod schemas for outbound messages, template configs, rules, settings, and webhook payloads
- `src/lib/whatsapp.ts` — Graph API sender (`sendTemplateMessage`, `sendTextMessage`) and `verifyWebhookSignature` (HMAC-SHA256)
- `src/lib/db.ts` — D1 query helpers and schema initialization/migrations for `app_settings`, `message_templates`, `message_rules`, `messages`, and `webhook_events`
- `src/lib/rules.ts` — Deterministic rule evaluation (matching inbound text/events against active template rules, cooldowns, caps, and opt-outs)
- `src/pages/index.astro` — Control console UI: send test/outbound template messages, inspect message log, and toggle message/template settings
- `src/pages/api/webhooks/whatsapp.ts` — Cloudflare Worker `GET` verification + `POST` inbound webhook & auto-template responder
- `src/pages/api/messages/send.ts` — Cloudflare Worker `POST /api/messages/send` route
- `src/pages/api/messages/index.ts` — Cloudflare Worker `GET /api/messages` route (recent inbound/outbound log and delivery statuses)
- `src/pages/api/templates/index.ts` — Cloudflare Worker `GET` / `POST` / `PATCH` routes for template definitions and parameter defaults
- `src/pages/api/settings/index.ts` — Cloudflare Worker `GET` / `PATCH` routes for global messaging controls and auto-response rules
- `src/test/*.test.ts` — Vitest unit and route tests