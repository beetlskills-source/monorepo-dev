import { describe, expect, it, vi } from "vitest";
import type { APIContext } from "astro";
import type {
  AppSettings,
  MessageTemplate,
} from "@repo/coachos-schemas";

vi.mock("cloudflare:workers", () => ({ env: {} }));

const { handleSendMessage } = await import("../pages/api/messages/send");
import type {
  SendDependencies,
  SendSender,
  SendStore,
} from "../pages/api/messages/send";

type Ctx = Pick<APIContext, "request">;

function context(body: unknown): Ctx {
  return {
    request: new Request("https://coachos.test/api/messages/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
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
  languageCode: "de_DE",
  category: "UTILITY",
  bodyParams: [
    { key: "name", required: true },
    { key: "order", defaultValue: "n/a" },
  ],
  enabled: true,
  updatedAt: "2026-11-30T00:00:00.000Z",
};

function makeStore(
  overrides: Partial<SendStore> = {},
): { store: SendStore; inserted: unknown[] } {
  const inserted: unknown[] = [];
  const store: SendStore = {
    async getSettings() {
      return settings;
    },
    async isOptedOut() {
      return false;
    },
    async countOutboundSince() {
      return 0;
    },
    async lastOutboundAt() {
      return null;
    },
    async getTemplateByName() {
      return template;
    },
    async insertMessage(input) {
      inserted.push(input);
      return true;
    },
    ...overrides,
  };
  return { store, inserted };
}

function makeSender(overrides: Partial<SendSender> = {}) {
  const sendTemplateMessage = vi.fn(async () => ({
    wamid: "wamid.S",
    status: "sent" as const,
    raw: { messages: [{ id: "wamid.S" }] },
  }));
  const sendTextMessage = vi.fn(async () => ({
    wamid: "wamid.T",
    status: "sent" as const,
    raw: { messages: [{ id: "wamid.T" }] },
  }));
  const sender: SendSender = { sendTemplateMessage, sendTextMessage, ...overrides };
  return { sender, sendTemplateMessage, sendTextMessage };
}

function deps(store: SendStore, sender: SendSender, now?: () => Date): SendDependencies {
  return { store, sender, ...(now ? { now } : {}) };
}

describe("handleSendMessage — validation & config", () => {
  it("returns 503 when the sender is not configured", async () => {
    const { store } = makeStore();
    const response = await handleSendMessage(
      context({ to: "6591234567", templateName: "welcome_message" }),
      { store },
    );
    expect(response.status).toBe(503);
  });

  it("returns 400 for an invalid body", async () => {
    const { store } = makeStore();
    const { sender } = makeSender();
    const response = await handleSendMessage(context("not-json"), deps(store, sender));
    expect(response.status).toBe(400);
  });

  it("returns 400 when a template send omits templateName", async () => {
    const { store } = makeStore();
    const { sender } = makeSender();
    const response = await handleSendMessage(
      context({ to: "6591234567" }),
      deps(store, sender),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "INVALID_REQUEST" });
  });
});

describe("handleSendMessage — enforcement order", () => {
  it("returns 423 when outbound is paused and never calls the API", async () => {
    const { store } = makeStore({
      getSettings: async () => ({ ...settings, outboundEnabled: false }),
    });
    const { sender, sendTemplateMessage } = makeSender();
    const response = await handleSendMessage(
      context({ to: "6591234567", templateName: "welcome_message" }),
      deps(store, sender),
    );
    expect(response.status).toBe(423);
    await expect(response.json()).resolves.toMatchObject({ error: "OUTBOUND_PAUSED" });
    expect(sendTemplateMessage).not.toHaveBeenCalled();
  });

  it("returns 409 for an opted-out recipient", async () => {
    const { store } = makeStore({ isOptedOut: async () => true });
    const { sender } = makeSender();
    const response = await handleSendMessage(
      context({ to: "6591234567", templateName: "welcome_message" }),
      deps(store, sender),
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: "RECIPIENT_OPTED_OUT" });
  });

  it("returns 429 when the daily cap is reached", async () => {
    const { store } = makeStore({ countOutboundSince: async () => 200 });
    const { sender } = makeSender();
    const response = await handleSendMessage(
      context({ to: "6591234567", templateName: "welcome_message" }),
      deps(store, sender),
    );
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toMatchObject({ error: "DAILY_CAP_REACHED" });
  });

  it("returns 429 during an active cooldown but allows ignoreCooldown", async () => {
    const now = () => new Date("2026-11-30T12:00:00.000Z");
    const { store } = makeStore({
      lastOutboundAt: async () => "2026-11-30T11:30:00.000Z",
    });
    const { sender } = makeSender();

    const blocked = await handleSendMessage(
      context({ to: "6591234567", templateName: "welcome_message" }),
      deps(store, sender, now),
    );
    expect(blocked.status).toBe(429);
    await expect(blocked.json()).resolves.toMatchObject({ error: "COOLDOWN_ACTIVE" });

    const allowed = await handleSendMessage(
      context({
        to: "6591234567",
        templateName: "welcome_message",
        parameters: ["Alice"],
        ignoreCooldown: true,
      }),
      deps(store, sender, now),
    );
    expect(allowed.status).toBe(200);
  });

  it("returns 404 for an unknown template and 409 when it is disabled", async () => {
    const { sender } = makeSender();
    const notFound = await handleSendMessage(
      context({ to: "6591234567", templateName: "missing" }),
      deps(makeStore({ getTemplateByName: async () => null }).store, sender),
    );
    expect(notFound.status).toBe(404);
    await expect(notFound.json()).resolves.toMatchObject({ error: "TEMPLATE_NOT_FOUND" });

    const disabled = await handleSendMessage(
      context({ to: "6591234567", templateName: "welcome_message" }),
      deps(makeStore({ getTemplateByName: async () => ({ ...template, enabled: false }) }).store, sender),
    );
    expect(disabled.status).toBe(409);
    await expect(disabled.json()).resolves.toMatchObject({ error: "TEMPLATE_DISABLED" });
  });

  it("returns 400 when required template parameters are missing", async () => {
    const { store } = makeStore();
    const { sender } = makeSender();
    const response = await handleSendMessage(
      context({ to: "6591234567", templateName: "welcome_message" }),
      deps(store, sender),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "INVALID_REQUEST" });
  });
});

describe("handleSendMessage — success & failure", () => {
  it("sends a template with ordered parameters and records the outbound row", async () => {
    const { store, inserted } = makeStore();
    const { sender, sendTemplateMessage } = makeSender();

    const response = await handleSendMessage(
      context({
        to: "+65 9123 4567",
        templateName: "welcome_message",
        parameters: ["Alice"],
      }),
      deps(store, sender),
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, message: { status: "sent", direction: "outbound" } });
    // Provided value first, then the slot default.
    expect(sendTemplateMessage).toHaveBeenCalledWith({
      to: "6591234567",
      templateName: "welcome_message",
      languageCode: "de_DE",
      bodyParameters: ["Alice", "n/a"],
    });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      direction: "outbound",
      recipientOrSender: "6591234567",
      templateName: "welcome_message",
      status: "sent",
    });
  });

  it("sends a plain text message", async () => {
    const { store } = makeStore();
    const { sender, sendTextMessage } = makeSender();
    const response = await handleSendMessage(
      context({ to: "6591234567", mode: "text", text: "hi" }),
      deps(store, sender),
    );
    expect(response.status).toBe(200);
    expect(sendTextMessage).toHaveBeenCalledWith({ to: "6591234567", text: "hi" });
  });

  it("returns 502 and records a failed row when the Graph API errors", async () => {
    const { store, inserted } = makeStore();
    const { sender, sendTemplateMessage } = makeSender();
    sendTemplateMessage.mockRejectedValueOnce(new Error("boom"));

    const response = await handleSendMessage(
      context({ to: "6591234567", templateName: "welcome_message", parameters: ["x"] }),
      deps(store, sender),
    );

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ error: "UPSTREAM_ERROR" });
    expect(inserted[0]).toMatchObject({ status: "failed", errorDetail: "boom" });
  });
});
