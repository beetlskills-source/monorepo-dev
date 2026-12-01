import { describe, expect, it, vi } from "vitest";
import type { APIContext } from "astro";
import type {
  AppSettings,
  MessageRule,
  MessageTemplate,
  TemplateUpsertRequest,
} from "@repo/coachos-schemas";

vi.mock("cloudflare:workers", () => ({ env: {} }));

const templatesApi = await import("../pages/api/templates/index");
const settingsApi = await import("../pages/api/settings/index");
import type { TemplateStore } from "../pages/api/templates/index";
import type { SettingsStore } from "../pages/api/settings/index";

type Ctx = Pick<APIContext, "request">;

function jsonContext(method: string, url: string, body?: unknown): Ctx {
  return {
    request: new Request(url, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  };
}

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

const settings: AppSettings = {
  autoReplyEnabled: false,
  outboundEnabled: true,
  defaultLanguageCode: "en_US",
  defaultCooldownMinutes: 60,
  dailyOutboundCap: 200,
  updatedAt: "2026-11-30T00:00:00.000Z",
};

function makeTemplateStore(initial: MessageTemplate[] = [template]): {
  store: TemplateStore;
  upserted: TemplateUpsertRequest[];
} {
  const upserted: TemplateUpsertRequest[] = [];
  let templates = [...initial];
  const store: TemplateStore = {
    async listTemplates() {
      return templates;
    },
    async getTemplateByName(name) {
      return templates.find((t) => t.name === name) ?? null;
    },
    async upsertTemplate(input) {
      upserted.push(input);
      const existing = templates.find((t) => t.name === input.name);
      const saved: MessageTemplate = {
        id: existing?.id ?? "tpl-new",
        name: input.name,
        languageCode: input.languageCode ?? existing?.languageCode ?? "en_US",
        category: input.category ?? existing?.category ?? "UTILITY",
        bodyParams: input.bodyParams ?? existing?.bodyParams ?? [],
        enabled: input.enabled ?? existing?.enabled ?? true,
        updatedAt: "2026-11-30T00:00:00.000Z",
      };
      templates = [...templates.filter((t) => t.name !== input.name), saved];
      return saved;
    },
  };
  return { store, upserted };
}

function makeSettingsStore(): {
  store: SettingsStore;
  state: { settings: AppSettings; rules: MessageRule[] };
} {
  const state = { settings: { ...settings }, rules: [rule] };
  const store: SettingsStore = {
    async getSettings() {
      return state.settings;
    },
    async listRules() {
      return state.rules;
    },
    async updateSettings(patch) {
      state.settings = { ...state.settings, ...patch };
      return state.settings;
    },
    async upsertRule(input) {
      const saved: MessageRule = {
        id: input.id ?? "rule-new",
        name: input.name,
        triggerType: input.triggerType,
        triggerPattern: input.triggerPattern ?? "",
        templateName: input.templateName,
        paramMapping: input.paramMapping ?? {},
        priority: input.priority ?? 100,
        enabled: input.enabled ?? true,
        updatedAt: "2026-11-30T00:00:00.000Z",
      };
      state.rules = [...state.rules.filter((r) => r.id !== saved.id), saved];
      return saved;
    },
  };
  return { store, state };
}

describe("/api/templates", () => {
  it("GET returns the template registry", async () => {
    const { store } = makeTemplateStore();
    const response = await templatesApi.handleListTemplates(
      jsonContext("GET", "https://coachos.test/api/templates"),
      { store },
    );
    await expect(response.json()).resolves.toEqual({ templates: [template] });
  });

  it("POST upserts a template", async () => {
    const { store, upserted } = makeTemplateStore();
    const response = await templatesApi.handleUpsertTemplate(
      jsonContext("POST", "https://coachos.test/api/templates", {
        name: "promo",
        bodyParams: [{ key: "code" }],
      }),
      { store },
    );
    expect(response.status).toBe(200);
    expect(upserted).toHaveLength(1);
    const body = (await response.json()) as { templates: MessageTemplate[] };
    expect(body.templates.map((t: MessageTemplate) => t.name)).toContain("promo");
  });

  it("POST rejects an invalid payload", async () => {
    const { store } = makeTemplateStore();
    const response = await templatesApi.handleUpsertTemplate(
      jsonContext("POST", "https://coachos.test/api/templates", { name: "" }),
      { store },
    );
    expect(response.status).toBe(400);
  });

  it("PATCH returns 404 for an unknown template and 200 for a known one", async () => {
    const { store } = makeTemplateStore();
    const missing = await templatesApi.handleUpdateTemplate(
      jsonContext("PATCH", "https://coachos.test/api/templates", { name: "missing" }),
      { store },
    );
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toMatchObject({ error: "TEMPLATE_NOT_FOUND" });

    const ok = await templatesApi.handleUpdateTemplate(
      jsonContext("PATCH", "https://coachos.test/api/templates", {
        name: "welcome_message",
        enabled: false,
      }),
      { store },
    );
    expect(ok.status).toBe(200);
  });
});

describe("/api/settings", () => {
  it("GET returns settings and rules", async () => {
    const { store } = makeSettingsStore();
    const response = await settingsApi.handleGetSettings(
      jsonContext("GET", "https://coachos.test/api/settings"),
      { store },
    );
    await expect(response.json()).resolves.toEqual({ settings, rules: [rule] });
  });

  it("PATCH updates settings and upserts a rule", async () => {
    const { store, state } = makeSettingsStore();
    const response = await settingsApi.handleUpdateSettings(
      jsonContext("PATCH", "https://coachos.test/api/settings", {
        settings: { autoReplyEnabled: true, dailyOutboundCap: 5 },
        rule: {
          name: "any",
          triggerType: "any_inbound",
          templateName: "welcome_message",
        },
      }),
      { store },
    );

    expect(response.status).toBe(200);
    expect(state.settings.autoReplyEnabled).toBe(true);
    expect(state.settings.dailyOutboundCap).toBe(5);
    expect(state.rules.some((r) => r.name === "any")).toBe(true);
  });

  it("PATCH requires at least one of settings / rule", async () => {
    const { store } = makeSettingsStore();
    const response = await settingsApi.handleUpdateSettings(
      jsonContext("PATCH", "https://coachos.test/api/settings", {}),
      { store },
    );
    expect(response.status).toBe(400);
  });

  it("returns 503 when storage is not configured", async () => {
    const response = await settingsApi.handleGetSettings(
      jsonContext("GET", "https://coachos.test/api/settings"),
      {},
    );
    expect(response.status).toBe(503);
  });
});
