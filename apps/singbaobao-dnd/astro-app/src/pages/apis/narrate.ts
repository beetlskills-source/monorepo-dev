export const prerender = false;

import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";

const OPENROUTER_MODEL = "openrouter/free";

type RulesEngineBinding = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
};

type NarrateWorkerEnv = {
  OPENROUTER_API_KEY?: string;
  RULES_ENGINE?: RulesEngineBinding;
  RULES_API_URL?: string;
  PUBLIC_RULES_API_URL?: string;
};

type CombatantLike = {
  id?: string;
  name?: string;
  role?: string;
  owner_user_id?: string | null;
  is_active?: boolean;
};

type RosterEntry = string | { id?: string; name?: string; claimedBy?: string };

type StoredGamePayload = {
  narrative?: string;
  narrative_entries?: string[];
  selected_pc_ids?: RosterEntry[];
  claimed_pcs?: RosterEntry[];
  active_npcs?: RosterEntry[];
  selected_combatant_ids?: RosterEntry[];
  state?: {
    narrative?: string;
    narrative_entries?: string[];
    selected_pc_ids?: RosterEntry[];
    claimed_pcs?: RosterEntry[];
    active_npcs?: RosterEntry[];
    selected_combatant_ids?: RosterEntry[];
  };
};

interface RosterSelectionInfo {
  hasExplicitSelection: boolean;
  selectedIds: Set<string>;
  selectedNames: Set<string>;
}

const BUILD_FALLBACK_RULES_API_URL =
  import.meta.env.RULES_API_URL ||
  import.meta.env.PUBLIC_RULES_API_URL ||
  "http://127.0.0.1:8001";

function getNarrateEnv(): NarrateWorkerEnv {
  return env as unknown as NarrateWorkerEnv;
}

function getFallbackRulesApiUrl(): string {
  const workerEnv = getNarrateEnv();
  return (
    workerEnv.RULES_API_URL ||
    workerEnv.PUBLIC_RULES_API_URL ||
    BUILD_FALLBACK_RULES_API_URL
  );
}

function getRulesEngineBinding(): RulesEngineBinding | undefined {
  return getNarrateEnv().RULES_ENGINE;
}

function buildRulesEngineUrl(path: string): {
  url: string;
  binding?: RulesEngineBinding;
} {
  const binding = getRulesEngineBinding();
  return {
    binding,
    url: binding
      ? `https://rules-engine.internal${path}`
      : `${getFallbackRulesApiUrl()}${path}`,
  };
}

/**
 * Stored roster entries may be bare ids (legacy `selected_c*_ids`) or the
 * `{ id, name, claimedBy }` objects persisted in `claimed_pcs` / `active_npcs`.
 * Collect both the id and the display name (lower-cased) so downstream
 * filtering by id or name stays accurate.
 */
function collectRosterKeys(list: unknown, ids: Set<string>, names: Set<string>): void {
  if (!Array.isArray(list)) return;
  for (const entry of list) {
    if (typeof entry === "string") {
      const key = entry.trim().toLowerCase();
      if (key) {
        ids.add(key);
        names.add(key);
      }
      continue;
    }
    if (entry && typeof entry === "object") {
      const obj = entry as { id?: unknown; name?: unknown };
      if (typeof obj.id === "string" && obj.id.trim()) {
        ids.add(obj.id.trim().toLowerCase());
      }
      if (typeof obj.name === "string" && obj.name.trim()) {
        names.add(obj.name.trim().toLowerCase());
      }
    }
  }
}

function extractRosterSelection(data: StoredGamePayload): RosterSelectionInfo {
  const rawIdLists = [
    data.selected_pc_ids,
    data.active_npcs,
    data.selected_combatant_ids,
    data.state?.selected_pc_ids,
    data.state?.active_npcs,
    data.state?.selected_combatant_ids,
  ];
  const rawClaimedLists = [data.claimed_pcs, data.state?.claimed_pcs];

  const hasExplicitSelection = rawIdLists.some((list) => Array.isArray(list) && list.length > 0);
  const selectedIds = new Set<string>();
  const selectedNames = new Set<string>();

  for (const list of rawIdLists) {
    collectRosterKeys(list, selectedIds, selectedNames);
  }
  for (const list of rawClaimedLists) {
    collectRosterKeys(list, selectedIds, selectedNames);
  }

  return { hasExplicitSelection, selectedIds, selectedNames };
}

function filterSelectedCombatants(
  combatants: unknown[],
  roster: RosterSelectionInfo
): unknown[] {
  if (!roster.hasExplicitSelection) {
    return combatants;
  }

  return combatants.filter((item) => {
    if (!item || typeof item !== "object") return false;
    const c = item as CombatantLike;
    const idKey = (c.id ?? "").trim().toLowerCase();
    const nameKey = (c.name ?? "").trim().toLowerCase();

    if (c.is_active === false) return false;
    if (idKey && roster.selectedIds.has(idKey)) return true;
    if (nameKey && roster.selectedNames.has(nameKey)) return true;

    return false;
  });
}

async function fetchStoredGameContext(gameId: string): Promise<{
  storedStory: string;
  roster: RosterSelectionInfo;
}> {
  const emptyRoster: RosterSelectionInfo = {
    hasExplicitSelection: false,
    selectedIds: new Set<string>(),
    selectedNames: new Set<string>(),
  };
  const normalizedId = gameId.trim().toUpperCase();
  if (!normalizedId) {
    return { storedStory: "", roster: emptyRoster };
  }

  const { url, binding } = buildRulesEngineUrl(
    `/games/${encodeURIComponent(normalizedId)}`
  );
  try {
    const res = await (binding ? binding.fetch(url) : fetch(url));
    if (!res.ok) {
      return { storedStory: "", roster: emptyRoster };
    }
    const data = (await res.json()) as StoredGamePayload;
    const roster = extractRosterSelection(data);

    let storedStory = "";
    if (typeof data.narrative === "string" && data.narrative.trim()) {
      storedStory = data.narrative.trim();
    } else if (Array.isArray(data.narrative_entries) && data.narrative_entries.length > 0) {
      storedStory = data.narrative_entries.filter(Boolean).join("\n\n");
    } else if (typeof data.state?.narrative === "string" && data.state.narrative.trim()) {
      storedStory = data.state.narrative.trim();
    }

    return { storedStory, roster };
  } catch {
    return { storedStory: "", roster: emptyRoster };
  }
}

async function persistNarrativeChunk(
  gameId: string,
  narrative: string
): Promise<{
  persisted: boolean;
  narrative?: string;
  narrative_entries?: string[];
}> {
  const normalizedId = gameId.trim().toUpperCase();
  const cleanNarrative = narrative.trim();
  if (!normalizedId || !cleanNarrative) {
    return { persisted: false };
  }

  const { url, binding } = buildRulesEngineUrl(
    `/games/${encodeURIComponent(normalizedId)}/narrative`
  );
  const init: RequestInit = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ narrative: cleanNarrative }),
  };

  try {
    const res = await (binding ? binding.fetch(url, init) : fetch(url, init));
    if (!res.ok) {
      return { persisted: false };
    }
    const payload = (await res.json()) as {
      narrative?: string;
      narrative_entries?: string[];
      state?: { narrative?: string; narrative_entries?: string[] };
    };
    return {
      persisted: true,
      narrative: payload.narrative ?? payload.state?.narrative,
      narrative_entries: payload.narrative_entries ?? payload.state?.narrative_entries,
    };
  } catch {
    return { persisted: false };
  }
}

export const POST: APIRoute = async ({ request }) => {
  const apiKey = getNarrateEnv().OPENROUTER_API_KEY;
  if (!apiKey) {
    return new Response(JSON.stringify({ error: "Missing OPENROUTER_API_KEY" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON request body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const {
    gameId,
    scenarioTitle,
    roundNumber,
    status,
    events,
    combatants,
    previousNarrative,
    pcCue,
    monsterCue,
  } = body as {
    gameId?: string;
    scenarioTitle?: string;
    roundNumber?: number;
    status?: string;
    events?: string[];
    combatants?: unknown[];
    previousNarrative?: string;
    pcCue?: string;
    monsterCue?: string;
  };

  const normalizedGameId =
    typeof gameId === "string" ? gameId.trim().toUpperCase() : "";
  const { storedStory, roster } = normalizedGameId
    ? await fetchStoredGameContext(normalizedGameId)
    : {
        storedStory: "",
        roster: {
          hasExplicitSelection: false,
          selectedIds: new Set<string>(),
          selectedNames: new Set<string>(),
        },
      };

  const storySoFar =
    storedStory ||
    (typeof previousNarrative === "string" ? previousNarrative.trim() : "");
  const activeCombatants = filterSelectedCombatants(
    Array.isArray(combatants) ? combatants : [],
    roster
  );

  const normalizedPcCue = typeof pcCue === "string" ? pcCue.trim() : "";
  const normalizedMonsterCue =
    typeof monsterCue === "string" ? monsterCue.trim() : "";

  const cueLines: string[] = [];
  if (normalizedPcCue) {
    cueLines.push(`Player Characters direction cue: ${normalizedPcCue}`);
  }
  if (normalizedMonsterCue) {
    cueLines.push(`Monsters direction cue: ${normalizedMonsterCue}`);
  }

  const prompt = [
    `Scenario: ${scenarioTitle ?? "Encounter"}`,
    `Round: ${roundNumber ?? 1} | Status: ${status ?? "IN_PROGRESS"}`,
    cueLines.length > 0 ? `Direction cues:\n${cueLines.join("\n")}` : "",
    storySoFar
      ? `Story so far:\n${storySoFar}`
      : "Story so far: The fight just began.",
    `Combat outcome events:\n${(events ?? []).join("\n") || "No events"}`,
    `Active selected combatants:\n${JSON.stringify(activeCombatants)}`,
    "Write 2-4 vivid, easy-to-follow sentences continuing the scene based strictly on the combat outcome above and the active selected combatants. Incorporate any direction cues into tone, intent, or framing without inventing HP changes, deaths, or actions that did not happen.",
  ]
    .filter(Boolean)
    .join("\n\n");

  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      models: [
        "nvidia/nemotron-3-ultra-550b-a55b:free",
        "google/gemma-4-26b-a4b-it:free",
        OPENROUTER_MODEL,
      ],
      reasoning: { enabled: false },
      chat_template_kwargs: { enable_thinking: false },
      max_tokens: 300,
      messages: [
        {
          role: "system",
          content:
            "/no_think\nYou are a Dungeon Master narrating tabletop combat in clear, engaging, everyday prose that is easy for players of all ages to follow.",
        },
        { role: "user", content: prompt },
      ],
    }),
  });

  const data = await res.json();
  if (!res.ok) {
    return new Response(
      JSON.stringify({
        error: data?.error?.message ?? "OpenRouter request failed",
      }),
      { status: res.status, headers: { "Content-Type": "application/json" } }
    );
  }

  const narrative = data?.choices?.[0]?.message?.content?.trim() ?? "";
  let persistedResult: {
    persisted: boolean;
    narrative?: string;
    narrative_entries?: string[];
  } = { persisted: false };

  if (normalizedGameId && narrative) {
    persistedResult = await persistNarrativeChunk(normalizedGameId, narrative);
  }

  return new Response(
    JSON.stringify({
      narrative,
      persisted: persistedResult.persisted,
      narrative_entries: persistedResult.narrative_entries,
      stored_narrative: persistedResult.narrative,
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }
  );
};