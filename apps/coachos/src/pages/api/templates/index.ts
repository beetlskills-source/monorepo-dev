import type { APIContext, APIRoute } from "astro";
import { env } from "cloudflare:workers";
import {
  TemplateUpsertRequestSchema,
  type MessageTemplate,
  type TemplateUpsertRequest,
} from "@repo/coachos-schemas";
import {
  getTemplateByName,
  listTemplates,
  upsertTemplate,
} from "../../../lib/db";
import { errorResponse, jsonResponse } from "../../../lib/http";

export const prerender = false;

/** Persistence operations the template handler needs (injectable for tests). */
export interface TemplateStore {
  listTemplates(): Promise<MessageTemplate[]>;
  getTemplateByName(name: string): Promise<MessageTemplate | null>;
  upsertTemplate(input: TemplateUpsertRequest): Promise<MessageTemplate>;
}

export interface TemplateDependencies {
  store?: TemplateStore;
}

/** Adapt a `D1Database` to the {@link TemplateStore} interface. */
export function createD1TemplateStore(db: D1Database): TemplateStore {
  return {
    listTemplates: () => listTemplates(db),
    getTemplateByName: (name) => getTemplateByName(db, name),
    upsertTemplate: (input) => upsertTemplate(db, input),
  };
}

/** `GET /api/templates` — the configured template registry. */
export async function handleListTemplates(
  _context: Pick<APIContext, "request">,
  dependencies: TemplateDependencies = {},
): Promise<Response> {
  if (!dependencies.store) return jsonResponse({ templates: [] });
  const templates = await dependencies.store.listTemplates();
  return jsonResponse({ templates });
}

/** Parse and validate a JSON body against the template upsert schema. */
async function parseTemplateBody(
  context: Pick<APIContext, "request">,
): Promise<{ ok: true; data: TemplateUpsertRequest } | { ok: false; response: Response }> {
  let json: unknown;
  try {
    json = await context.request.json();
  } catch {
    return {
      ok: false,
      response: errorResponse(400, "INVALID_REQUEST", "Body must be valid JSON."),
    };
  }
  const parsed = TemplateUpsertRequestSchema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      response: errorResponse(
        400,
        "INVALID_REQUEST",
        parsed.error.issues[0]?.message ?? "Invalid template payload.",
      ),
    };
  }
  return { ok: true, data: parsed.data };
}

/** `POST /api/templates` — create or upsert a template config by `name`. */
export async function handleUpsertTemplate(
  context: Pick<APIContext, "request">,
  dependencies: TemplateDependencies = {},
): Promise<Response> {
  if (!dependencies.store) {
    return errorResponse(503, "CONFIG_ERROR", "Template storage is not configured.");
  }
  const body = await parseTemplateBody(context);
  if (!body.ok) return body.response;

  await dependencies.store.upsertTemplate(body.data);
  const templates = await dependencies.store.listTemplates();
  return jsonResponse({ templates });
}

/**
 * `PATCH /api/templates` — update an existing template by `name`
 * (`404 TEMPLATE_NOT_FOUND` when it does not exist yet).
 */
export async function handleUpdateTemplate(
  context: Pick<APIContext, "request">,
  dependencies: TemplateDependencies = {},
): Promise<Response> {
  if (!dependencies.store) {
    return errorResponse(503, "CONFIG_ERROR", "Template storage is not configured.");
  }
  const body = await parseTemplateBody(context);
  if (!body.ok) return body.response;

  const existing = await dependencies.store.getTemplateByName(body.data.name);
  if (!existing) {
    return errorResponse(
      404,
      "TEMPLATE_NOT_FOUND",
      `Template "${body.data.name}" is not configured.`,
    );
  }

  await dependencies.store.upsertTemplate(body.data);
  const templates = await dependencies.store.listTemplates();
  return jsonResponse({ templates });
}

/** Production dependencies backed by the D1 binding. */
function d1Deps(): TemplateDependencies {
  return { store: createD1TemplateStore(env.DB) };
}

export const GET: APIRoute = (context) => handleListTemplates(context, d1Deps());

export const POST: APIRoute = (context) =>
  handleUpsertTemplate(context, d1Deps());

export const PATCH: APIRoute = (context) =>
  handleUpdateTemplate(context, d1Deps());
