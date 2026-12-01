import { describe, expect, it, vi } from "vitest";
import type { APIContext } from "astro";
import type {
  AppSettings,
  MessageRule,
  MessageTemplate,
} from "@repo/coachos-schemas";

/** Stub the Workers-only module so the route module imports under Node. */
vi.mock("cloudflare:workers", () => ({ env: {} }));

const { handleWhatsAppWebhook, handleWebhookVerification } = await import(
  "../pages/api/webhooks/whatsapp"
);
import type { WebhookDependencies, WebhookStore } from "../pages/api/webhooks/whatsapp";

const SECRET = "app-secret";
const VERIFY_TOKEN = "verify-token";

type Ctx = Pick<APIContext, "request">;

/** Compute the `sha256=<hex>` signature WhatsApp sends for a raw body. */
async function sign(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return `sha256=${[...new Uint8Array(mac)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")}`;
}

function inboundPayload(id: string, from: string, body: string) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba-1",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { phone_number_id: "12345" },
              messages: [
                { id, from, timestamp: "1700000000", type: "text", text: { body } },
              ],
            },
          },
        ],
      },
    ],
  };
}

function statusPayload(wamid: string, status: string) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba-1",
        changes: [
          {
            field: "messages",
            value: { statuses: [{ id: wamid, status, recipient_id: "6591234567" }] },
          },
        ],
      },
    ],
  };
}

async function postContext(body: string, signature?: string): Promise<Ctx> {
  const headers = new Headers({ "content-type": "application/json" });
  if (signature !== undefined) headers.set("x-hub-signature-256", signature);
  return {
    request: new Request("https://coachos.test/api/webhooks/whatsapp", {
      method: "POST",
      headers,
      body,
    }),
  };
}

function getContext(query: string): Ctx {
  return {
    request: new Request(`https://coachos.test/api/webhooks/whatsapp?${query}`),
  };
}

const settings: AppSettings = {
  autoReplyEnabled: false,
  outboundEnabled: true,
  defaultLanguageCode: "en_US",
  defaultCooldownMinutes: 60,
  dailyOutboundCap: 200,
  updatedAt: "2026-11-30T00:00:00.000Z",
};

const template: MessageTemplate = {
  id: "tpl-1",
  name: "welcome_message",
  languageCode: "en_US",
  category: "UTILITY",
  bodyParams: [{ key: "name" }],
  enabled: true,
  updatedAt: "2026-11-30T00:00:00.000Z",
};

const rule: MessageRule = {
  id: "rule-1",
  name: "hello",
  triggerType: "keyword",
  triggerPattern: "hello",
  templateName: "welcome_message",
  paramMapping: { name: "{{sender}}" },
  priority: 100,
  enabled: true,
  updatedAt: "2026-11-30T00:00:00.000Z",
};

interface StoreState {
  events: Array<{ id: string; kind: string }>;
  inserted: unknown[];
  statuses: Array<{ wamid: string; status: string }>;
}

function makeStore(
  overrides: Partial<WebhookStore> = {},
  state: StoreState = { events: [], inserted: [], statuses: [] },
): { store: WebhookStore; state: StoreState } {
  const store: WebhookStore = {
    async recordEvent(id, kind) {
      if (state.events.some((event) => event.id === id && event.kind === kind)) {
        return false;
      }
      state.events.push({ id, kind });
      return true;
    },
    async insertMessage(input) {
      state.inserted.push(input);
      return true;
    },
    async updateMessageStatusByWamid(wamid, status) {
      state.statuses.push({ wamid, status });
    },
    async getSettings() {
      return settings;
    },
    async listRules() {
      return [];
    },
    async listTemplates() {
      return [];
    },
    async isOptedOut() {
      return false;
    },
    async lastOutboundAt() {
      return null;
    },
    async countOutboundSince() {
      return 0;
    },
    ...overrides,
  };
  return { store, state };
}

describe("handleWebhookVerification (GET)", () => {
  it("returns the exact challenge for a matching subscribe handshake", async () => {
    const response = handleWebhookVerification(
      getContext("hub.mode=subscribe&hub.verify_token=verify-token&hub.challenge=1158201444"),
      VERIFY_TOKEN,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    await expect(response.text()).resolves.toBe("1158201444");
  });

  it("returns 403 for a wrong token, wrong mode, or missing config", () => {
    expect(
      handleWebhookVerification(
        getContext("hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=x"),
        VERIFY_TOKEN,
      ).status,
    ).toBe(403);
    expect(
      handleWebhookVerification(
        getContext("hub.mode=other&hub.verify_token=verify-token&hub.challenge=x"),
        VERIFY_TOKEN,
      ).status,
    ).toBe(403);
    expect(
      handleWebhookVerification(getContext("hub.mode=subscribe&hub.challenge=x"), undefined)
        .status,
    ).toBe(403);
  });
});

describe("handleWhatsAppWebhook (POST) — signature", () => {
  it("returns 401 and writes nothing for a missing or invalid signature", async () => {
    const { store, state } = makeStore();
    const body = JSON.stringify(inboundPayload("wamid.1", "6591234567", "hello"));

    const missing = await handleWhatsAppWebhook(await postContext(body), {
      appSecret: SECRET,
      store,
    });
    expect(missing.status).toBe(401);

    const invalid = await handleWhatsAppWebhook(
      await postContext(body, await sign("wrong-secret", body)),
      { appSecret: SECRET, store },
    );
    expect(invalid.status).toBe(401);

    expect(state.events).toHaveLength(0);
    expect(state.inserted).toHaveLength(0);
  });

  it("returns 400 for a non-JSON body after a valid signature", async () => {
    const { store } = makeStore();
    const body = "not-json";
    const response = await handleWhatsAppWebhook(
      await postContext(body, await sign(SECRET, body)),
      { appSecret: SECRET, store },
    );
    expect(response.status).toBe(400);
  });
});

describe("handleWhatsAppWebhook (POST) — persistence", () => {
  it("persists an inbound message and returns 200 { ok: true }", async () => {
    const { store, state } = makeStore();
    const body = JSON.stringify(inboundPayload("wamid.IN", "6591234567", "hello"));

    const response = await handleWhatsAppWebhook(
      await postContext(body, await sign(SECRET, body)),
      { appSecret: SECRET, store, now: () => new Date("2026-11-30T12:00:00.000Z") },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted[0]).toMatchObject({
      wamid: "wamid.IN",
      direction: "inbound",
      recipientOrSender: "6591234567",
      messageType: "text",
      status: "received",
    });
  });

  it("deduplicates a re-delivered message", async () => {
    const { store, state } = makeStore();
    const body = JSON.stringify(inboundPayload("wamid.DUP", "6591234567", "hello"));
    const deps: WebhookDependencies = { appSecret: SECRET, store };

    await handleWhatsAppWebhook(await postContext(body, await sign(SECRET, body)), deps);
    await handleWhatsAppWebhook(await postContext(body, await sign(SECRET, body)), deps);

    expect(state.inserted).toHaveLength(1);
  });

  it("updates a message's delivery status from a status event", async () => {
    const { store, state } = makeStore();
    const body = JSON.stringify(statusPayload("wamid.OUT", "delivered"));
    await handleWhatsAppWebhook(await postContext(body, await sign(SECRET, body)), {
      appSecret: SECRET,
      store,
    });
    expect(state.statuses).toEqual([{ wamid: "wamid.OUT", status: "delivered" }]);
  });
});

describe("handleWhatsAppWebhook (POST) — auto-reply", () => {
  it("sends the matched template and logs both inbound and outbound rows", async () => {
    const { store, state } = makeStore({
      getSettings: async () => ({ ...settings, autoReplyEnabled: true }),
      listRules: async () => [rule],
      listTemplates: async () => [template],
    });
    const sendTemplateMessage = vi.fn(async () => ({
      wamid: "wamid.AUTO",
      status: "sent" as const,
      raw: { messages: [{ id: "wamid.AUTO" }] },
    }));
    const body = JSON.stringify(inboundPayload("wamid.IN2", "6591234567", "hello coach"));

    const response = await handleWhatsAppWebhook(
      await postContext(body, await sign(SECRET, body)),
      {
        appSecret: SECRET,
        store,
        sender: { sendTemplateMessage },
        now: () => new Date("2026-11-30T12:00:00.000Z"),
      },
    );

    expect(response.status).toBe(200);
    expect(sendTemplateMessage).toHaveBeenCalledWith({
      to: "6591234567",
      templateName: "welcome_message",
      languageCode: "en_US",
      bodyParameters: ["6591234567"],
    });
    expect(state.inserted).toHaveLength(2);
    expect(state.inserted[1]).toMatchObject({
      wamid: "wamid.AUTO",
      direction: "outbound",
      messageType: "template",
      templateName: "welcome_message",
      status: "sent",
    });
  });

  it("does not auto-reply when auto-reply is disabled", async () => {
    const { store, state } = makeStore({
      listRules: async () => [rule],
      listTemplates: async () => [template],
    });
    const sendTemplateMessage = vi.fn();
    const body = JSON.stringify(inboundPayload("wamid.IN3", "6591234567", "hello"));

    await handleWhatsAppWebhook(await postContext(body, await sign(SECRET, body)), {
      appSecret: SECRET,
      store,
      sender: { sendTemplateMessage },
    });

    expect(sendTemplateMessage).not.toHaveBeenCalled();
    expect(state.inserted).toHaveLength(1);
  });

  it("records a failed outbound row when the Graph API send throws", async () => {
    const { store, state } = makeStore({
      getSettings: async () => ({ ...settings, autoReplyEnabled: true }),
      listRules: async () => [rule],
      listTemplates: async () => [template],
    });
    const sendTemplateMessage = vi.fn(async () => {
      throw new Error("graph down");
    });
    const body = JSON.stringify(inboundPayload("wamid.IN4", "6591234567", "hello"));

    await handleWhatsAppWebhook(await postContext(body, await sign(SECRET, body)), {
      appSecret: SECRET,
      store,
      sender: { sendTemplateMessage },
    });

    expect(state.inserted).toHaveLength(2);
    expect(state.inserted[1]).toMatchObject({
      direction: "outbound",
      status: "failed",
      errorDetail: "graph down",
    });
  });
});
