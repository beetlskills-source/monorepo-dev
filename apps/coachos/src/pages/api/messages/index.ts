import type { APIContext, APIRoute } from "astro";
import { env } from "cloudflare:workers";
import type { MessageRecord } from "@repo/coachos-schemas";
import { listMessages, type ListMessagesOptions } from "../../../lib/db";
import { jsonResponse } from "../../../lib/http";
import { normalizePhoneNumber } from "../../../lib/whatsapp";

export const prerender = false;

/** Default and maximum page sizes for the message log. */
export const DEFAULT_MESSAGE_LIMIT = 50;
export const MAX_MESSAGE_LIMIT = 200;

/** Persistence operations the list handler needs (injectable for tests). */
export interface ListStore {
  listMessages(options: ListMessagesOptions): Promise<MessageRecord[]>;
}

export interface ListDependencies {
  store?: ListStore;
}

/** Adapt a `D1Database` to the {@link ListStore} interface. */
export function createD1ListStore(db: D1Database): ListStore {
  return { listMessages: (options) => listMessages(db, options) };
}

/** Parse the `limit` query param, clamping to `[1, MAX_MESSAGE_LIMIT]`. */
export function resolveLimit(value: string | null): number {
  if (value === null || value.trim() === "") return DEFAULT_MESSAGE_LIMIT;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_MESSAGE_LIMIT;
  return Math.max(1, Math.min(parsed, MAX_MESSAGE_LIMIT));
}

/**
 * `GET /api/messages` — the recent inbound/outbound log and delivery statuses,
 * newest first. Optional `limit` (default 50, max 200) and `phone` filters.
 */
export async function handleListMessages(
  context: Pick<APIContext, "request">,
  dependencies: ListDependencies = {},
): Promise<Response> {
  if (!dependencies.store) {
    return jsonResponse({ messages: [] });
  }

  const params = new URL(context.request.url).searchParams;
  const limit = resolveLimit(params.get("limit"));
  const phoneParam = params.get("phone");
  const phone = phoneParam ? normalizePhoneNumber(phoneParam) : undefined;

  const messages = await dependencies.store.listMessages({
    limit,
    ...(phone ? { phone } : {}),
  });
  return jsonResponse({ messages });
}

/** Production route: reads the message log from D1. */
export const GET: APIRoute = (context) =>
  handleListMessages(context, { store: createD1ListStore(env.DB) });
