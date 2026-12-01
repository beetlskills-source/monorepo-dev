/** Minimal JSON response helpers shared by the API routes. */

import type { ApiErrorCode } from "@repo/coachos-schemas";

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Shape of every non-2xx response from the coachos API. */
export interface ApiErrorBody {
  error: ApiErrorCode;
  message: string;
}

export function errorResponse(
  status: number,
  error: ApiErrorCode,
  message: string,
): Response {
  return jsonResponse({ error, message } satisfies ApiErrorBody, status);
}
