import { describe, expect, it, vi } from "vitest";
import {
  createWhatsAppClient,
  DEFAULT_WHATSAPP_API_VERSION,
  mapInboundMessageType,
  normalizePhoneNumber,
  verifyWebhookSignature,
} from "../lib/whatsapp";

/** Compute the `sha256=<hex>` signature WhatsApp sends for a raw body. */
async function sign(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(body),
  );
  const hex = [...new Uint8Array(mac)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
}

describe("normalizePhoneNumber", () => {
  it("strips non-digits including a leading plus and separators", () => {
    expect(normalizePhoneNumber("+65 9123 4567")).toBe("6591234567");
    expect(normalizePhoneNumber("65-9123-4567")).toBe("6591234567");
    expect(normalizePhoneNumber("6591234567")).toBe("6591234567");
  });

  it("returns an empty string for input with no digits", () => {
    expect(normalizePhoneNumber("abc")).toBe("");
  });
});

describe("verifyWebhookSignature", () => {
  it("accepts a matching sha256 signature", async () => {
    const body = '{"hello":"world"}';
    expect(await verifyWebhookSignature("secret", body, await sign("secret", body))).toBe(
      true,
    );
  });

  it("accepts a bare hex digest without the sha256= prefix", async () => {
    const body = "payload";
    const prefixed = await sign("secret", body);
    expect(await verifyWebhookSignature("secret", body, prefixed.slice(7))).toBe(true);
  });

  it("rejects a mismatched signature", async () => {
    const body = "payload";
    expect(await verifyWebhookSignature("secret", body, await sign("other", body))).toBe(
      false,
    );
  });

  it("rejects a missing secret or signature", async () => {
    expect(await verifyWebhookSignature(undefined, "body", "sha256=abc")).toBe(false);
    expect(await verifyWebhookSignature("secret", "body", null)).toBe(false);
    expect(await verifyWebhookSignature("secret", "body", "")).toBe(false);
  });
});

describe("mapInboundMessageType", () => {
  it("maps known WhatsApp types to the persisted enum", () => {
    expect(mapInboundMessageType("text")).toBe("text");
    expect(mapInboundMessageType("template")).toBe("template");
    expect(mapInboundMessageType("interactive")).toBe("interactive");
    expect(mapInboundMessageType("image")).toBe("other");
  });
});

describe("createWhatsAppClient", () => {
  it("posts a template send with ordered body parameters", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ messages: [{ id: "wamid.ABC" }] }), {
          status: 200,
        }),
    );
    const client = createWhatsAppClient({
      accessToken: "token",
      phoneNumberId: "12345",
      apiVersion: "v22.0",
      fetchImpl,
    });

    const result = await client.sendTemplateMessage({
      to: "+65 9123 4567",
      templateName: "welcome_message",
      languageCode: "en_US",
      bodyParameters: ["Alice"],
    });

    expect(result).toEqual({ wamid: "wamid.ABC", status: "sent", raw: { messages: [{ id: "wamid.ABC" }] } });
    expect(client.endpoint).toBe("https://graph.facebook.com/v22.0/12345/messages");

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://graph.facebook.com/v22.0/12345/messages");
    const body = JSON.parse(init!.body as string);
    expect(body).toMatchObject({
      messaging_product: "whatsapp",
      to: "6591234567",
      type: "template",
      template: {
        name: "welcome_message",
        language: { code: "en_US" },
        components: [
          { type: "body", parameters: [{ type: "text", text: "Alice" }] },
        ],
      },
    });
    expect(init!.headers).toMatchObject({ Authorization: "Bearer token" });
  });

  it("defaults the API version when unset", () => {
    const client = createWhatsAppClient({
      accessToken: "t",
      phoneNumberId: "9",
      fetchImpl: vi.fn<typeof fetch>(),
    });
    expect(client.endpoint).toContain(`/${DEFAULT_WHATSAPP_API_VERSION}/`);
  });

  it("posts a text send", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ messages: [{ id: "wamid.T" }] }), { status: 200 }),
    );
    const client = createWhatsAppClient({
      accessToken: "token",
      phoneNumberId: "12345",
      fetchImpl,
    });

    await client.sendTextMessage({ to: "6591234567", text: "hi" });
    const [, init] = fetchImpl.mock.calls[0]!;
    expect(JSON.parse(init!.body as string)).toMatchObject({
      type: "text",
      to: "6591234567",
      text: { body: "hi", preview_url: false },
    });
  });

  it("throws a WhatsAppError carrying the Graph error on a non-2xx response", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({ error: { message: "Bad token", code: 190 } }),
        { status: 401 },
      ),
    );
    const client = createWhatsAppClient({
      accessToken: "bad",
      phoneNumberId: "12345",
      fetchImpl,
    });

    await expect(
      client.sendTextMessage({ to: "6591234567", text: "hi" }),
    ).rejects.toMatchObject({ name: "WhatsAppError", status: 401, code: 190 });
  });
});
