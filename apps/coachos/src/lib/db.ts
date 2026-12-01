/**
 * D1 accessors for the coachos tables: `app_settings`, `message_templates`,
 * `message_rules`, `messages`, `opted_out_contacts`, and `webhook_events`.
 *
 * Every function takes the `D1Database` binding so the helpers stay a pure
 * function of the current request's environment. Snake_case columns are mapped
 * to the camelCase shapes defined in `@repo/coachos-schemas`.
 */

import {
  type AppSettings,
  type AppSettingsPatch,
  type MessageRecord,
  type MessageRule,
  type MessageRuleInput,
  type MessageTemplate,
  type TemplateBodyParam,
  type TemplateUpsertRequest,
  type MessageDirection,
  type MessageStatus,
  type MessageType,
} from "@repo/coachos-schemas";

/** Fixed primary key of the singleton `app_settings` row. */
export const APP_SETTINGS_ID = "default";

/** Documented defaults for a freshly-created settings row. */
export const DEFAULT_LANGUAGE_CODE = "en_US";
export const DEFAULT_COOLDOWN_MINUTES = 60;
export const DEFAULT_DAILY_OUTBOUND_CAP = 200;
export const DEFAULT_RULE_PRIORITY = 100;
export const DEFAULT_TEMPLATE_CATEGORY = "UTILITY";

/* -------------------------------------------------------------------------- */
/* app_settings                                                               */
/* -------------------------------------------------------------------------- */

interface AppSettingsRow {
  auto_reply_enabled: number;
  outbound_enabled: number;
  default_language_code: string;
  default_cooldown_minutes: number;
  daily_outbound_cap: number;
  updated_at: string;
}

function toBool(value: number): boolean {
  return value !== 0;
}

function mapSettings(row: AppSettingsRow): AppSettings {
  return {
    autoReplyEnabled: toBool(row.auto_reply_enabled),
    outboundEnabled: toBool(row.outbound_enabled),
    defaultLanguageCode: row.default_language_code,
    defaultCooldownMinutes: row.default_cooldown_minutes,
    dailyOutboundCap: row.daily_outbound_cap,
    updatedAt: row.updated_at,
  };
}

const SETTINGS_COLUMNS =
  "auto_reply_enabled, outbound_enabled, default_language_code, default_cooldown_minutes, daily_outbound_cap, updated_at";

/** Column name for each patchable settings field. */
const SETTINGS_COLUMN_BY_KEY: Record<keyof AppSettingsPatch, string> = {
  autoReplyEnabled: "auto_reply_enabled",
  outboundEnabled: "outbound_enabled",
  defaultLanguageCode: "default_language_code",
  defaultCooldownMinutes: "default_cooldown_minutes",
  dailyOutboundCap: "daily_outbound_cap",
};

/**
 * Read the singleton settings row, creating it with defaults on first use so
 * callers never have to special-case a missing row.
 */
export async function getAppSettings(db: D1Database): Promise<AppSettings> {
  const row = await db
    .prepare(`SELECT ${SETTINGS_COLUMNS} FROM app_settings WHERE id = ? LIMIT 1`)
    .bind(APP_SETTINGS_ID)
    .first<AppSettingsRow>();
  if (row) return mapSettings(row);

  await db
    .prepare(
      `INSERT OR IGNORE INTO app_settings (id, auto_reply_enabled, outbound_enabled, default_language_code, default_cooldown_minutes, daily_outbound_cap, updated_at)
       VALUES (?, 0, 1, ?, ?, ?, ?)`,
    )
    .bind(
      APP_SETTINGS_ID,
      DEFAULT_LANGUAGE_CODE,
      DEFAULT_COOLDOWN_MINUTES,
      DEFAULT_DAILY_OUTBOUND_CAP,
      new Date().toISOString(),
    )
    .run();

  const created = await db
    .prepare(`SELECT ${SETTINGS_COLUMNS} FROM app_settings WHERE id = ? LIMIT 1`)
    .bind(APP_SETTINGS_ID)
    .first<AppSettingsRow>();
  // The INSERT above guarantees a row; this guards against a driver anomaly.
  return created ? mapSettings(created) : defaultSettings();
}

/** In-memory defaults used only if the row cannot be read back. */
function defaultSettings(): AppSettings {
  return {
    autoReplyEnabled: false,
    outboundEnabled: true,
    defaultLanguageCode: DEFAULT_LANGUAGE_CODE,
    defaultCooldownMinutes: DEFAULT_COOLDOWN_MINUTES,
    dailyOutboundCap: DEFAULT_DAILY_OUTBOUND_CAP,
    updatedAt: new Date().toISOString(),
  };
}

/** Patch the singleton settings row and return the updated settings. */
export async function updateAppSettings(
  db: D1Database,
  patch: AppSettingsPatch,
): Promise<AppSettings> {
  await getAppSettings(db); // ensure the row exists

  const assignments: string[] = [];
  const values: unknown[] = [];
  for (const key of Object.keys(patch) as (keyof AppSettingsPatch)[]) {
    const value = patch[key];
    if (value === undefined) continue;
    assignments.push(`${SETTINGS_COLUMN_BY_KEY[key]} = ?`);
    values.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
  }
  assignments.push("updated_at = ?");
  values.push(new Date().toISOString(), APP_SETTINGS_ID);

  await db
    .prepare(
      `UPDATE app_settings SET ${assignments.join(", ")} WHERE id = ?`,
    )
    .bind(...values)
    .run();

  return getAppSettings(db);
}

/* -------------------------------------------------------------------------- */
/* message_templates                                                          */
/* -------------------------------------------------------------------------- */

interface MessageTemplateRow {
  id: string;
  name: string;
  language_code: string;
  category: string;
  body_params_json: string;
  enabled: number;
  updated_at: string;
}

const TEMPLATE_COLUMNS =
  "id, name, language_code, category, body_params_json, enabled, updated_at";

/** Parse `body_params_json`, tolerating malformed stored values. */
function parseBodyParams(json: string): TemplateBodyParam[] {
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry): TemplateBodyParam[] => {
      if (
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as { key?: unknown }).key === "string"
      ) {
        const record = entry as {
          key: string;
          label?: unknown;
          defaultValue?: unknown;
          required?: unknown;
        };
        return [
          {
            key: record.key,
            ...(typeof record.label === "string" ? { label: record.label } : {}),
            ...(typeof record.defaultValue === "string"
              ? { defaultValue: record.defaultValue }
              : {}),
            ...(typeof record.required === "boolean"
              ? { required: record.required }
              : {}),
          },
        ];
      }
      return [];
    });
  } catch {
    return [];
  }
}

function mapTemplate(row: MessageTemplateRow): MessageTemplate {
  return {
    id: row.id,
    name: row.name,
    languageCode: row.language_code,
    category: row.category,
    bodyParams: parseBodyParams(row.body_params_json),
    enabled: toBool(row.enabled),
    updatedAt: row.updated_at,
  };
}

/** List every template, newest-updated first. */
export async function listTemplates(
  db: D1Database,
): Promise<MessageTemplate[]> {
  const result = await db
    .prepare(`SELECT ${TEMPLATE_COLUMNS} FROM message_templates ORDER BY name`)
    .all<MessageTemplateRow>();
  return (result?.results ?? []).map(mapTemplate);
}

/** Read a template by its exact WhatsApp name, or `null`. */
export async function getTemplateByName(
  db: D1Database,
  name: string,
): Promise<MessageTemplate | null> {
  const row = await db
    .prepare(
      `SELECT ${TEMPLATE_COLUMNS} FROM message_templates WHERE name = ? LIMIT 1`,
    )
    .bind(name)
    .first<MessageTemplateRow>();
  return row ? mapTemplate(row) : null;
}

/** Read a template by its local id, or `null`. */
export async function getTemplateById(
  db: D1Database,
  id: string,
): Promise<MessageTemplate | null> {
  const row = await db
    .prepare(
      `SELECT ${TEMPLATE_COLUMNS} FROM message_templates WHERE id = ? LIMIT 1`,
    )
    .bind(id)
    .first<MessageTemplateRow>();
  return row ? mapTemplate(row) : null;
}

/**
 * Create or upsert a template keyed by its unique `name`. Omitted fields keep
 * their existing value on update, or the documented default on insert.
 */
export async function upsertTemplate(
  db: D1Database,
  input: TemplateUpsertRequest,
): Promise<MessageTemplate> {
  const existing = await getTemplateByName(db, input.name);
  const now = new Date().toISOString();

  const row = {
    id: existing?.id ?? crypto.randomUUID(),
    name: input.name,
    language_code:
      input.languageCode ?? existing?.languageCode ?? DEFAULT_LANGUAGE_CODE,
    category: input.category ?? existing?.category ?? DEFAULT_TEMPLATE_CATEGORY,
    body_params_json: JSON.stringify(
      input.bodyParams ?? existing?.bodyParams ?? [],
    ),
    enabled: (input.enabled ?? existing?.enabled ?? true) ? 1 : 0,
    updated_at: now,
  };

  await db
    .prepare(
      `INSERT INTO message_templates (id, name, language_code, category, body_params_json, enabled, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         language_code = excluded.language_code,
         category = excluded.category,
         body_params_json = excluded.body_params_json,
         enabled = excluded.enabled,
         updated_at = excluded.updated_at`,
    )
    .bind(
      row.id,
      row.name,
      row.language_code,
      row.category,
      row.body_params_json,
      row.enabled,
      row.updated_at,
    )
    .run();

  const saved = await getTemplateByName(db, input.name);
  if (!saved) throw new Error("Failed to persist message template.");
  return saved;
}

/* -------------------------------------------------------------------------- */
/* message_rules                                                              */
/* -------------------------------------------------------------------------- */

interface MessageRuleRow {
  id: string;
  name: string;
  trigger_type: string;
  trigger_pattern: string;
  template_name: string;
  param_mapping_json: string;
  priority: number;
  enabled: number;
  updated_at: string;
}

const RULE_COLUMNS =
  "id, name, trigger_type, trigger_pattern, template_name, param_mapping_json, priority, enabled, updated_at";

function parseParamMapping(json: string): Record<string, string> {
  try {
    const parsed = JSON.parse(json);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const mapping: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") mapping[key] = value;
    }
    return mapping;
  } catch {
    return {};
  }
}

function mapRule(row: MessageRuleRow): MessageRule {
  return {
    id: row.id,
    name: row.name,
    triggerType: row.trigger_type as MessageRule["triggerType"],
    triggerPattern: row.trigger_pattern,
    templateName: row.template_name,
    paramMapping: parseParamMapping(row.param_mapping_json),
    priority: row.priority,
    enabled: toBool(row.enabled),
    updatedAt: row.updated_at,
  };
}

/** List every rule, lowest priority (runs first) first. */
export async function listRules(db: D1Database): Promise<MessageRule[]> {
  const result = await db
    .prepare(`SELECT ${RULE_COLUMNS} FROM message_rules ORDER BY priority, name`)
    .all<MessageRuleRow>();
  return (result?.results ?? []).map(mapRule);
}

/** Read a rule by id, or `null`. */
export async function getRuleById(
  db: D1Database,
  id: string,
): Promise<MessageRule | null> {
  const row = await db
    .prepare(`SELECT ${RULE_COLUMNS} FROM message_rules WHERE id = ? LIMIT 1`)
    .bind(id)
    .first<MessageRuleRow>();
  return row ? mapRule(row) : null;
}

/**
 * Create or update a rule. A supplied `id` targets an existing rule (omitted
 * fields keep their stored value); otherwise a new rule is inserted.
 */
export async function upsertRule(
  db: D1Database,
  input: MessageRuleInput,
): Promise<MessageRule> {
  const existing = input.id ? await getRuleById(db, input.id) : null;
  const now = new Date().toISOString();

  const row: MessageRuleRow = {
    id: existing?.id ?? input.id ?? crypto.randomUUID(),
    name: input.name,
    trigger_type: input.triggerType,
    trigger_pattern: input.triggerPattern ?? existing?.triggerPattern ?? "",
    template_name: input.templateName,
    param_mapping_json: JSON.stringify(
      input.paramMapping ?? existing?.paramMapping ?? {},
    ),
    priority: input.priority ?? existing?.priority ?? DEFAULT_RULE_PRIORITY,
    enabled: (input.enabled ?? existing?.enabled ?? true) ? 1 : 0,
    updated_at: now,
  };

  await db
    .prepare(
      `INSERT INTO message_rules (id, name, trigger_type, trigger_pattern, template_name, param_mapping_json, priority, enabled, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         trigger_type = excluded.trigger_type,
         trigger_pattern = excluded.trigger_pattern,
         template_name = excluded.template_name,
         param_mapping_json = excluded.param_mapping_json,
         priority = excluded.priority,
         enabled = excluded.enabled,
         updated_at = excluded.updated_at`,
    )
    .bind(
      row.id,
      row.name,
      row.trigger_type,
      row.trigger_pattern,
      row.template_name,
      row.param_mapping_json,
      row.priority,
      row.enabled,
      row.updated_at,
    )
    .run();

  const saved = await getRuleById(db, row.id);
  if (!saved) throw new Error("Failed to persist message rule.");
  return saved;
}

/* -------------------------------------------------------------------------- */
/* messages                                                                   */
/* -------------------------------------------------------------------------- */

interface MessageRow {
  id: string;
  wamid: string | null;
  direction: string;
  recipient_or_sender: string;
  message_type: string;
  template_name: string | null;
  payload_json: string;
  status: string;
  error_detail: string | null;
  created_at: string;
}

const MESSAGE_COLUMNS =
  "id, wamid, direction, recipient_or_sender, message_type, template_name, payload_json, status, error_detail, created_at";

function mapMessage(row: MessageRow): MessageRecord {
  return {
    id: row.id,
    wamid: row.wamid,
    direction: row.direction as MessageDirection,
    recipientOrSender: row.recipient_or_sender,
    messageType: row.message_type as MessageType,
    templateName: row.template_name,
    payloadJson: row.payload_json,
    status: row.status as MessageStatus,
    errorDetail: row.error_detail,
    createdAt: row.created_at,
  };
}

/** Fields needed to persist a message row. */
export interface InsertMessageInput {
  id?: string;
  wamid?: string | null;
  direction: MessageDirection;
  recipientOrSender: string;
  messageType: MessageType;
  templateName?: string | null;
  /** Raw JSON payload; a string is stored verbatim, anything else serialized. */
  payload: unknown;
  status: MessageStatus;
  errorDetail?: string | null;
  createdAt?: string;
}

/**
 * Insert a message row. Uniqueness on `wamid` makes this an INSERT OR IGNORE so
 * a re-delivered webhook never duplicates a message; returns whether a new row
 * was actually written.
 */
export async function insertMessage(
  db: D1Database,
  input: InsertMessageInput,
): Promise<boolean> {
  const payloadJson =
    typeof input.payload === "string"
      ? input.payload
      : JSON.stringify(input.payload ?? null);

  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO messages (id, wamid, direction, recipient_or_sender, message_type, template_name, payload_json, status, error_detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.id ?? crypto.randomUUID(),
      input.wamid ?? null,
      input.direction,
      input.recipientOrSender,
      input.messageType,
      input.templateName ?? null,
      payloadJson,
      input.status,
      input.errorDetail ?? null,
      input.createdAt ?? new Date().toISOString(),
    )
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/** Read a message by its `wamid`, or `null`. */
export async function getMessageByWamid(
  db: D1Database,
  wamid: string,
): Promise<MessageRecord | null> {
  const row = await db
    .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE wamid = ? LIMIT 1`)
    .bind(wamid)
    .first<MessageRow>();
  return row ? mapMessage(row) : null;
}

/**
 * Update the delivery `status` (and optional error detail) of a message
 * identified by its `wamid`. Best-effort: a status for an unknown wamid is a
 * no-op.
 */
export async function updateMessageStatusByWamid(
  db: D1Database,
  wamid: string,
  status: MessageStatus,
  errorDetail: string | null = null,
): Promise<void> {
  await db
    .prepare(
      `UPDATE messages SET status = ?, error_detail = COALESCE(?, error_detail) WHERE wamid = ?`,
    )
    .bind(status, errorDetail, wamid)
    .run();
}

/** Options for {@link listMessages}. */
export interface ListMessagesOptions {
  /** Maximum rows (already clamped by the route). */
  limit: number;
  /** Optional E.164-digits filter on `recipient_or_sender`. */
  phone?: string;
}

/** List messages newest-first, optionally filtered to one phone number. */
export async function listMessages(
  db: D1Database,
  options: ListMessagesOptions,
): Promise<MessageRecord[]> {
  const limit = Math.max(1, Math.min(options.limit, 200));
  const result = options.phone
    ? await db
        .prepare(
          `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE recipient_or_sender = ? ORDER BY created_at DESC LIMIT ?`,
        )
        .bind(options.phone, limit)
        .all<MessageRow>()
    : await db
        .prepare(
          `SELECT ${MESSAGE_COLUMNS} FROM messages ORDER BY created_at DESC LIMIT ?`,
        )
        .bind(limit)
        .all<MessageRow>();
  return (result?.results ?? []).map(mapMessage);
}

/** Count outbound messages created at or after `sinceIso` (rolling daily cap). */
export async function countOutboundSince(
  db: D1Database,
  sinceIso: string,
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS total FROM messages WHERE direction = 'outbound' AND created_at >= ?`,
    )
    .bind(sinceIso)
    .first<{ total: number | null }>();
  return row?.total ?? 0;
}

/** Most recent outbound message timestamp to a phone number, or `null`. */
export async function lastOutboundAt(
  db: D1Database,
  phone: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT created_at FROM messages WHERE direction = 'outbound' AND recipient_or_sender = ? ORDER BY created_at DESC LIMIT 1`,
    )
    .bind(phone)
    .first<{ created_at: string | null }>();
  return row?.created_at ?? null;
}

/* -------------------------------------------------------------------------- */
/* opted_out_contacts                                                         */
/* -------------------------------------------------------------------------- */

/** Whether a phone number is on the opt-out list. */
export async function isOptedOut(
  db: D1Database,
  phone: string,
): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS found FROM opted_out_contacts WHERE phone = ? LIMIT 1")
    .bind(phone)
    .first<{ found: number }>();
  return row !== null;
}

/* -------------------------------------------------------------------------- */
/* webhook_events                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Record a raw webhook event id. Returns `true` when the event is new, or
 * `false` when it was already processed (INSERT OR IGNORE on the id), giving
 * webhook dedupe independent of the message `wamid`.
 */
export async function recordWebhookEvent(
  db: D1Database,
  id: string,
  kind: string,
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO webhook_events (id, kind, created_at) VALUES (?, ?, ?)`,
    )
    .bind(id, kind, new Date().toISOString())
    .run();
  return (result.meta?.changes ?? 0) > 0;
}
