import type { APIContext, APIRoute } from "astro";
import { env } from "cloudflare:workers";
import {
  SettingsUpdateRequestSchema,
  type AppSettings,
  type AppSettingsPatch,
  type MessageRule,
  type MessageRuleInput,
} from "@repo/coachos-schemas";
import {
  getAppSettings,
  listRules,
  updateAppSettings,
  upsertRule,
} from "../../../lib/db";
import { errorResponse, jsonResponse } from "../../../lib/http";

export const prerender = false;

/** Persistence operations the settings handler needs (injectable for tests). */
export interface SettingsStore {
  getSettings(): Promise<AppSettings>;
  listRules(): Promise<MessageRule[]>;
  updateSettings(patch: AppSettingsPatch): Promise<AppSettings>;
  upsertRule(input: MessageRuleInput): Promise<MessageRule>;
}

export interface SettingsDependencies {
  store?: SettingsStore;
}

/** Adapt a `D1Database` to the {@link SettingsStore} interface. */
export function createD1SettingsStore(db: D1Database): SettingsStore {
  return {
    getSettings: () => getAppSettings(db),
    listRules: () => listRules(db),
    updateSettings: (patch) => updateAppSettings(db, patch),
    upsertRule: (input) => upsertRule(db, input),
  };
}

/** `GET /api/settings` — global controls plus the auto-response rules. */
export async function handleGetSettings(
  _context: Pick<APIContext, "request">,
  dependencies: SettingsDependencies = {},
): Promise<Response> {
  if (!dependencies.store) {
    return errorResponse(503, "CONFIG_ERROR", "Settings storage is not configured.");
  }
  const [settings, rules] = await Promise.all([
    dependencies.store.getSettings(),
    dependencies.store.listRules(),
  ]);
  return jsonResponse({ settings, rules });
}

/**
 * `PATCH /api/settings` — update global controls and/or create/update/toggle a
 * single auto-response rule.
 */
export async function handleUpdateSettings(
  context: Pick<APIContext, "request">,
  dependencies: SettingsDependencies = {},
): Promise<Response> {
  if (!dependencies.store) {
    return errorResponse(503, "CONFIG_ERROR", "Settings storage is not configured.");
  }

  let json: unknown;
  try {
    json = await context.request.json();
  } catch {
    return errorResponse(400, "INVALID_REQUEST", "Body must be valid JSON.");
  }

  const parsed = SettingsUpdateRequestSchema.safeParse(json);
  if (!parsed.success) {
    return errorResponse(
      400,
      "INVALID_REQUEST",
      parsed.error.issues[0]?.message ?? "Invalid settings payload.",
    );
  }

  if (parsed.data.settings) {
    await dependencies.store.updateSettings(parsed.data.settings);
  }
  if (parsed.data.rule) {
    await dependencies.store.upsertRule(parsed.data.rule);
  }

  const [settings, rules] = await Promise.all([
    dependencies.store.getSettings(),
    dependencies.store.listRules(),
  ]);
  return jsonResponse({ settings, rules });
}

/** Production dependencies backed by the D1 binding. */
function d1Deps(): SettingsDependencies {
  return { store: createD1SettingsStore(env.DB) };
}

export const GET: APIRoute = (context) => handleGetSettings(context, d1Deps());

export const PATCH: APIRoute = (context) =>
  handleUpdateSettings(context, d1Deps());
