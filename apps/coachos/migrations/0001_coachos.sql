-- coachos: WhatsApp Cloud API control app schema (Cloudflare D1 / SQLite).
-- Column names, defaults, and constraints mirror SPEC.md section 2 exactly.

-- Global messaging controls. A single row with the fixed id 'default'.
CREATE TABLE IF NOT EXISTS "app_settings" (
  "id" text NOT NULL PRIMARY KEY,
  "auto_reply_enabled" integer NOT NULL DEFAULT 0,
  "outbound_enabled" integer NOT NULL DEFAULT 1,
  "default_language_code" text NOT NULL DEFAULT 'en_US',
  "default_cooldown_minutes" integer NOT NULL DEFAULT 60,
  "daily_outbound_cap" integer NOT NULL DEFAULT 200,
  "updated_at" text NOT NULL
);

-- Locally-managed WhatsApp template metadata. Approval still happens in the
-- Meta WhatsApp Manager; this row controls selection/parameters/dispatch.
CREATE TABLE IF NOT EXISTS "message_templates" (
  "id" text NOT NULL PRIMARY KEY,
  "name" text NOT NULL UNIQUE,
  "language_code" text NOT NULL DEFAULT 'en_US',
  "category" text NOT NULL DEFAULT 'UTILITY',
  "body_params_json" text NOT NULL DEFAULT '[]',
  "enabled" integer NOT NULL DEFAULT 1,
  "updated_at" text NOT NULL
);

-- Auto-response rules mapping an inbound trigger to a template.
CREATE TABLE IF NOT EXISTS "message_rules" (
  "id" text NOT NULL PRIMARY KEY,
  "name" text NOT NULL,
  "trigger_type" text NOT NULL,
  "trigger_pattern" text NOT NULL,
  "template_name" text NOT NULL,
  "param_mapping_json" text NOT NULL DEFAULT '{}',
  "priority" integer NOT NULL DEFAULT 100,
  "enabled" integer NOT NULL DEFAULT 1,
  "updated_at" text NOT NULL
);

-- Inbound messages, outbound sends, and delivery statuses. Unique wamid gives
-- webhook dedupe (INSERT OR IGNORE) for free.
CREATE TABLE IF NOT EXISTS "messages" (
  "id" text NOT NULL PRIMARY KEY,
  "wamid" text UNIQUE,
  "direction" text NOT NULL,
  "recipient_or_sender" text NOT NULL,
  "message_type" text NOT NULL,
  "template_name" text,
  "payload_json" text NOT NULL,
  "status" text NOT NULL,
  "error_detail" text,
  "created_at" text NOT NULL
);

CREATE INDEX IF NOT EXISTS "messages_phone_idx"
  ON "messages" ("recipient_or_sender", "direction", "created_at");
CREATE INDEX IF NOT EXISTS "messages_created_at_idx"
  ON "messages" ("created_at");

-- Recipients who asked not to be messaged. Outbound sends are blocked.
CREATE TABLE IF NOT EXISTS "opted_out_contacts" (
  "phone" text NOT NULL PRIMARY KEY,
  "reason" text,
  "created_at" text NOT NULL
);

-- Raw webhook deliveries keyed by the WhatsApp event id, so a re-delivered
-- message/status event is processed at most once.
CREATE TABLE IF NOT EXISTS "webhook_events" (
  "id" text NOT NULL PRIMARY KEY,
  "kind" text NOT NULL,
  "created_at" text NOT NULL
);

-- Seed the singleton settings row so the first request always reads defaults.
INSERT OR IGNORE INTO "app_settings" ("id", "updated_at")
VALUES ('default', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
