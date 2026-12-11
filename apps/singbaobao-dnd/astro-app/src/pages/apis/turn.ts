import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";

export const prerender = false;

export interface ConditionSpec {
  type: "Poisoned" | "Dodging" | "Burning";
  duration_rounds?: number | null;
  damage_dice?: [number, number];
}

export interface ActionSpec {
  kind?: "weapon" | "spell";
  name: string;
  ability: "STR" | "DEX" | "CON" | "INT" | "WIS" | "CHA";
  damage_dice?: [number, number];
  damage_type?: "SLASHING" | "PIERCING" | "BLUDGEONING" | "FIRE" | "COLD" | "POISON";
  proficient?: boolean;
  applies_condition?: ConditionSpec | null;
}

export type CombatantAction = ActionSpec;

export interface CombatantSpec {
  id: string;
  name: string;
  role?: "player" | "monster" | "npc" | "enemy";
  owner_user_id?: string | null;
  controllers?: string[];
  allow_takeover?: boolean;
  co_control?: boolean;
  character_class?: string;
  level?: number;
  max_hp: number;
  current_hp?: number | null;
  base_ac: number;
  speed?: number | null;
  ability_scores?: Record<string, number>;
  proficient_abilities?: string[];
  resistances?: string[];
  conditions?: ConditionSpec[];
  initiative?: number;
  actions?: ActionSpec[];
}

export interface RosterCharacterSelection {
  id: string;
  name: string;
  claimedBy?: string;
}

export interface SessionMemberRecord {
  display_name?: string;
  role?: string;
  combatant_ids?: string[];
}

export interface SessionActionMeta {
  type: string;
  actorUserId?: string;
  summary?: string;
  at?: number;
}

export interface SessionTurnMeta {
  roundNumber?: number;
  turnIndex?: number;
  status?: string;
  actorName?: string;
  targetName?: string;
  events?: string[];
  at?: number;
}

export interface StoredGameState {
  game_id?: string | null;
  round_number: number;
  max_rounds: number;
  turn_index: number;
  initiative_rolled: boolean;
  turn_order_ids: string[];
  status: string;
  combatants: CombatantSpec[];
  claimed_pcs?: RosterCharacterSelection[];
  active_npcs?: RosterCharacterSelection[];
  encounter_id?: string | null;
  encounter_name?: string | null;
  encounter_level?: number | null;
  gm_user_id?: string | null;
  members?: Record<string, SessionMemberRecord>;
  narrative_entries?: string[];
  narrative?: string;
  last_action?: SessionActionMeta | null;
  last_turn?: SessionTurnMeta | null;
}

export interface CreateGameResponse {
  game_id: string;
  gm_user_id?: string;
  state: StoredGameState;
  ws_url?: string;
}

export interface JoinGameResponse {
  game_id: string;
  user_id: string;
  role: string;
  combatant_ids: string[];
  state: StoredGameState;
  ws_url?: string;
}

export interface GetGameResponse {
  game_id: string;
  state: StoredGameState;
  narrative?: string;
  narrative_entries?: string[];
  ws_url?: string;
}

export interface TurnActionPayload {
  action?:
    | "create"
    | "join"
    | "unclaim"
    | "release"
    | "resolve"
    | "narrative"
    | "roster"
    | "sync_roster";
  game_id?: string;
  actor_user_id?: string;
  display_name?: string;
  combatant_id?: string;
  combatant_ids?: string[];
  claimed_pcs?: RosterCharacterSelection[];
  active_npcs?: RosterCharacterSelection[];
  user_id?: string;
  takeover?: boolean;
  initial_state?: Partial<StoredGameState>;
  action_index?: number;
  target_index?: number;
  combatants?: CombatantSpec[] | null;
  pc_cue?: string | null;
  monster_cue?: string | null;
  narrative?: string;
}

export interface CombatantState {
  id: string;
  name: string;
  role: string;
  owner_user_id?: string | null;
  controllers?: string[];
  allow_takeover?: boolean;
  current_hp: number;
  max_hp: number;
  armor_class: number;
  initiative: number;
  is_alive: boolean;
  conditions: string[];
}

export interface ResolveTurnResponse {
  events: string[];
  acted: boolean;
  hit: boolean;
  damage_dealt: number;
  target_defeated: boolean;
  round_number: number;
  max_rounds: number;
  turn_index: number;
  turn_order_ids: string[];
  status: string;
  combatants: CombatantState[];
  ws_url?: string;
}

type RulesEngineBinding = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
};

type WorkerEnvWithWs = {
  RULES_ENGINE?: RulesEngineBinding;
  PUBLIC_RULES_WS_URL?: string;
  RULES_WS_URL?: string;
  RULES_API_URL?: string;
  PUBLIC_RULES_API_URL?: string;
};

const BUILD_FALLBACK_RULES_API_URL =
  import.meta.env.RULES_API_URL ||
  import.meta.env.PUBLIC_RULES_API_URL ||
  "http://127.0.0.1:8001";

const BUILD_CONFIGURED_WS_BASE =
  import.meta.env.PUBLIC_RULES_WS_URL ||
  import.meta.env.RULES_WS_URL ||
  "";

function getWorkerEnv(): WorkerEnvWithWs {
  return env as unknown as WorkerEnvWithWs;
}

function getRulesApiFallbackUrl(): string {
  const workerEnv = getWorkerEnv();
  return (
    workerEnv.RULES_API_URL ||
    workerEnv.PUBLIC_RULES_API_URL ||
    BUILD_FALLBACK_RULES_API_URL
  );
}

function getConfiguredWsBase(): string {
  const workerEnv = getWorkerEnv();
  return (
    workerEnv.PUBLIC_RULES_WS_URL ||
    workerEnv.RULES_WS_URL ||
    BUILD_CONFIGURED_WS_BASE
  );
}

function normalizeGameId(raw: string | null | undefined): string {
  return (raw ?? "").trim().toUpperCase();
}

function getRulesEngineBinding(): RulesEngineBinding | undefined {
  return getWorkerEnv().RULES_ENGINE;
}

function toWsOrigin(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return undefined;
  if (trimmed.startsWith("wss://") || trimmed.startsWith("ws://")) {
    return trimmed;
  }
  if (trimmed.startsWith("https://")) {
    return "wss://" + trimmed.slice("https://".length);
  }
  if (trimmed.startsWith("http://")) {
    return "ws://" + trimmed.slice("http://".length);
  }
  return undefined;
}

function buildWebSocketUrl(gameId: string): string | undefined {
  const normalizedId = normalizeGameId(gameId);
  if (!normalizedId) return undefined;

  const explicitWs = toWsOrigin(getConfiguredWsBase());
  if (explicitWs) {
    return `${explicitWs}/ws?game_id=${encodeURIComponent(normalizedId)}`;
  }

  const hasServiceBinding = Boolean(getRulesEngineBinding());
  if (!hasServiceBinding) {
    const fallbackWs = toWsOrigin(getRulesApiFallbackUrl());
    if (fallbackWs) {
      return `${fallbackWs}/ws?game_id=${encodeURIComponent(normalizedId)}`;
    }
  }

  // No configured WebSocket origin and no service-binding fallback: the Astro
  // app exposes no /ws route, so omit ws_url rather than emit a dead URL.
  return undefined;
}

async function callRulesEngine(path: string, init: RequestInit): Promise<Response> {
  const rulesEngine = getRulesEngineBinding();
  const url = rulesEngine
    ? `https://rules-engine.internal${path}`
    : `${getRulesApiFallbackUrl()}${path}`;

  return rulesEngine ? rulesEngine.fetch(url, init) : fetch(url, init);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function relayUpstream(
  upstream: Response,
  extra?: Record<string, unknown>
): Promise<Response> {
  const text = await upstream.text();
  if (!upstream.ok) {
    try {
      const parsed = JSON.parse(text);
      return jsonResponse(parsed, upstream.status);
    } catch {
      return jsonResponse({ error: text || "Upstream error" }, upstream.status);
    }
  }
  if (extra) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      return jsonResponse({ ...parsed, ...extra }, upstream.status);
    } catch {
      // Fall through to raw text
    }
  }
  return new Response(text, {
    status: upstream.status,
    headers: { "Content-Type": "application/json" },
  });
}

function syncMembersMap(
  members: Record<string, SessionMemberRecord> | undefined,
  combatants: CombatantSpec[],
  actorUserId?: string,
  displayName?: string
): Record<string, SessionMemberRecord> {
  const nextMembers: Record<string, SessionMemberRecord> = {};

  if (members && typeof members === "object") {
    for (const [uid, record] of Object.entries(members)) {
      if (!uid.trim()) continue;
      nextMembers[uid] = {
        display_name: record?.display_name ?? "Player",
        role: record?.role ?? "player",
        combatant_ids: [],
      };
    }
  }

  if (actorUserId && actorUserId.trim()) {
    const cleanId = actorUserId.trim();
    if (!nextMembers[cleanId]) {
      nextMembers[cleanId] = {
        display_name: displayName?.trim() || "Player",
        role: "player",
        combatant_ids: [],
      };
    } else if (displayName?.trim()) {
      nextMembers[cleanId].display_name = displayName.trim();
    }
  }

  for (const c of combatants) {
    const owner = (c.owner_user_id ?? "").trim();
    if (!owner) continue;
    if (!nextMembers[owner]) {
      nextMembers[owner] = {
        display_name: "Player",
        role: "player",
        combatant_ids: [],
      };
    }
    const existingIds = nextMembers[owner].combatant_ids ?? [];
    if (!existingIds.includes(c.id)) {
      nextMembers[owner].combatant_ids = [...existingIds, c.id];
    }
  }

  return nextMembers;
}

function releaseCombatantsForUser(
  combatants: CombatantSpec[],
  targetIds: Set<string>,
  userId: string
): CombatantSpec[] {
  return combatants.map((c) => {
    if (!targetIds.has(c.id)) return c;
    const nextControllers = Array.isArray(c.controllers)
      ? c.controllers.filter((uid) => uid !== userId)
      : [];
    const shouldClearOwner = !c.owner_user_id || c.owner_user_id === userId;
    return {
      ...c,
      owner_user_id: shouldClearOwner ? null : c.owner_user_id,
      controllers: nextControllers,
    };
  });
}

function applyRosterSelectionToCombatants(
  combatants: CombatantSpec[],
  claimedPcs: RosterCharacterSelection[],
  activeNpcs: RosterCharacterSelection[],
  actorUserId: string
): CombatantSpec[] {
  const claimedMap = new Map<string, string | null>();
  for (const pc of claimedPcs) {
    claimedMap.set(pc.id, pc.claimedBy ?? (actorUserId || "player"));
  }

  const activeNpcIds = new Set(activeNpcs.map((npc) => npc.id));

  return combatants.map((c) => {
    const role = (c.role ?? "player").toLowerCase();
    if (role === "monster" || role === "npc") {
      return {
        ...c,
        owner_user_id: activeNpcIds.has(c.id) ? c.owner_user_id ?? "gm" : null,
      };
    }

    const ownerFromClaim = claimedMap.has(c.id) ? claimedMap.get(c.id) ?? null : null;
    return {
      ...c,
      owner_user_id: ownerFromClaim,
      controllers: ownerFromClaim ? [ownerFromClaim] : [],
    };
  });
}

async function handleJoin(
  requestUrl: URL,
  payload: TurnActionPayload,
  gameId: string,
  headers: Record<string, string>
): Promise<Response> {
  const wsUrl = buildWebSocketUrl(gameId);
  const wsExtra = wsUrl ? { ws_url: wsUrl } : undefined;
  const requestedUserId = (payload.user_id ?? payload.actor_user_id ?? "").trim();
  const displayName = (payload.display_name ?? "Player").trim() || "Player";

  const joinBody = {
    display_name: displayName,
    combatant_id: payload.combatant_id ?? null,
    user_id: requestedUserId || null,
    takeover: Boolean(payload.takeover),
  };

  const upstream = await callRulesEngine(
    `/games/${encodeURIComponent(gameId)}/join`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(joinBody),
    }
  );

  const text = await upstream.text();
  if (!upstream.ok) {
    try {
      return jsonResponse(JSON.parse(text), upstream.status);
    } catch {
      return jsonResponse({ error: text || "Join failed" }, upstream.status);
    }
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return new Response(text, {
      status: upstream.status,
      headers: { "Content-Type": "application/json" },
    });
  }

  const assignedUserId =
    (typeof parsed.user_id === "string" && parsed.user_id.trim()) ||
    requestedUserId ||
    `member_${crypto.randomUUID().slice(0, 8)}`;

  return jsonResponse(
    {
      ...parsed,
      game_id: gameId,
      user_id: assignedUserId,
      actor_user_id: assignedUserId,
      ...wsExtra,
    },
    upstream.status
  );
}

async function handleRosterSync(
  requestUrl: URL,
  payload: TurnActionPayload,
  gameId: string,
  headers: Record<string, string>
): Promise<Response> {
  const actorUserId = (payload.actor_user_id ?? payload.user_id ?? "").trim();
  const claimedPcs = Array.isArray(payload.claimed_pcs) ? payload.claimed_pcs : [];
  const activeNpcs = Array.isArray(payload.active_npcs) ? payload.active_npcs : [];
  const wsUrl = buildWebSocketUrl(gameId);
  const wsExtra = wsUrl ? { ws_url: wsUrl } : undefined;

  const directUpstream = await callRulesEngine(
    `/games/${encodeURIComponent(gameId)}/roster`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        user_id: actorUserId || null,
        claimed_pcs: claimedPcs,
        active_npcs: activeNpcs,
        combatants: payload.combatants ?? null,
        broadcast: true,
      }),
    }
  );

  if (directUpstream.status !== 404 && directUpstream.status !== 405) {
    return relayUpstream(directUpstream, {
      actor_user_id: actorUserId,
      claimed_pcs: claimedPcs,
      active_npcs: activeNpcs,
      ...wsExtra,
    });
  }

  const query = actorUserId ? `?user_id=${encodeURIComponent(actorUserId)}` : "";
  const currentRes = await callRulesEngine(
    `/games/${encodeURIComponent(gameId)}${query}`,
    { method: "GET" }
  );

  let currentState: Partial<StoredGameState> = {};
  if (currentRes.ok) {
    const currentData = (await currentRes.json()) as GetGameResponse;
    currentState = currentData.state ?? {};
  }

  const baseCombatants =
    Array.isArray(payload.combatants) && payload.combatants.length > 0
      ? payload.combatants
      : currentState.combatants ?? [];

  const updatedCombatants = applyRosterSelectionToCombatants(
    baseCombatants,
    claimedPcs,
    activeNpcs,
    actorUserId
  );

  const updatedMembers = syncMembersMap(
    currentState.members,
    updatedCombatants,
    actorUserId,
    payload.display_name
  );

  const updatedState: StoredGameState = {
    round_number: currentState.round_number ?? 1,
    max_rounds: currentState.max_rounds ?? 10,
    turn_index: currentState.turn_index ?? 0,
    initiative_rolled: currentState.initiative_rolled ?? true,
    turn_order_ids: currentState.turn_order_ids ?? [],
    status: currentState.status ?? "IN_PROGRESS",
    ...currentState,
    game_id: gameId,
    combatants: updatedCombatants,
    claimed_pcs: claimedPcs,
    active_npcs: activeNpcs,
    members: updatedMembers,
  };

  const putRes = await callRulesEngine(`/games/${encodeURIComponent(gameId)}/state`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      state: updatedState,
      claimed_pcs: claimedPcs,
      active_npcs: activeNpcs,
      user_id: actorUserId || undefined,
      broadcast: true,
    }),
  });

  if (putRes.ok) {
    try {
      const putJson = (await putRes.json()) as Record<string, unknown>;
      return jsonResponse(
        {
          game_id: gameId,
          user_id: actorUserId,
          actor_user_id: actorUserId,
          claimed_pcs: claimedPcs,
          active_npcs: activeNpcs,
          ...putJson,
          state: (putJson.state as StoredGameState | undefined) ?? updatedState,
          ...wsExtra,
        },
        200
      );
    } catch {
      // Fall through to structured response
    }
  }

  return jsonResponse(
    {
      game_id: gameId,
      user_id: actorUserId,
      actor_user_id: actorUserId,
      claimed_pcs: claimedPcs,
      active_npcs: activeNpcs,
      state: updatedState,
      ...wsExtra,
    },
    200
  );
}

async function handleUnclaim(
  requestUrl: URL,
  payload: TurnActionPayload,
  gameId: string,
  headers: Record<string, string>
): Promise<Response> {
  const userId = (payload.user_id ?? payload.actor_user_id ?? "").trim();
  const targetIds = new Set<string>(
    [
      ...(payload.combatant_id ? [payload.combatant_id] : []),
      ...(Array.isArray(payload.combatant_ids) ? payload.combatant_ids : []),
    ]
      .map((id) => id.trim())
      .filter(Boolean)
  );

  if (!userId) {
    return jsonResponse({ error: "user_id is required to unclaim" }, 400);
  }
  if (targetIds.size === 0) {
    return jsonResponse({ error: "combatant_id is required to unclaim" }, 400);
  }

  const wsUrl = buildWebSocketUrl(gameId);
  const wsExtra = wsUrl ? { ws_url: wsUrl } : undefined;

  const directUpstream = await callRulesEngine(
    `/games/${encodeURIComponent(gameId)}/unclaim`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        user_id: userId,
        combatant_id: payload.combatant_id ?? null,
        combatant_ids: Array.from(targetIds),
        broadcast: true,
      }),
    }
  );

  if (directUpstream.status !== 404 && directUpstream.status !== 405) {
    return relayUpstream(directUpstream, wsExtra);
  }

  const currentRes = await callRulesEngine(
    `/games/${encodeURIComponent(gameId)}?user_id=${encodeURIComponent(userId)}`,
    { method: "GET" }
  );
  if (!currentRes.ok) {
    return relayUpstream(currentRes, wsExtra);
  }

  const currentData = (await currentRes.json()) as GetGameResponse;
  const currentState = currentData.state;
  const currentCombatants = currentState?.combatants ?? [];
  const updatedCombatants = releaseCombatantsForUser(
    currentCombatants,
    targetIds,
    userId
  );
  const nextClaimedPcs = (currentState?.claimed_pcs ?? []).filter(
    (pc) => !targetIds.has(pc.id)
  );
  const nextActiveNpcs = (currentState?.active_npcs ?? []).filter(
    (npc) => !targetIds.has(npc.id)
  );
  const updatedMembers = syncMembersMap(
    currentState?.members,
    updatedCombatants,
    userId
  );

  const updatedState: StoredGameState = {
    ...currentState,
    game_id: gameId,
    combatants: updatedCombatants,
    claimed_pcs: nextClaimedPcs,
    active_npcs: nextActiveNpcs,
    members: updatedMembers,
  };

  const putRes = await callRulesEngine(`/games/${encodeURIComponent(gameId)}/state`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      state: updatedState,
      claimed_pcs: nextClaimedPcs,
      active_npcs: nextActiveNpcs,
      user_id: userId,
      broadcast: true,
    }),
  });

  if (putRes.ok) {
    try {
      const putJson = (await putRes.json()) as Record<string, unknown>;
      return jsonResponse(
        {
          game_id: gameId,
          user_id: userId,
          claimed_pcs: nextClaimedPcs,
          active_npcs: nextActiveNpcs,
          combatant_ids: updatedCombatants
            .filter((c) => c.owner_user_id === userId)
            .map((c) => c.id),
          ...putJson,
          state: (putJson.state as StoredGameState | undefined) ?? updatedState,
          ...wsExtra,
        },
        200
      );
    } catch {
      // Fall through to structured response
    }
  }

  return jsonResponse(
    {
      game_id: gameId,
      user_id: userId,
      claimed_pcs: nextClaimedPcs,
      active_npcs: nextActiveNpcs,
      combatant_ids: updatedCombatants
        .filter((c) => c.owner_user_id === userId)
        .map((c) => c.id),
      state: updatedState,
      ...wsExtra,
    },
    200
  );
}

export const GET: APIRoute = async ({ url }) => {
  try {
    const gameId = normalizeGameId(url.searchParams.get("game_id"));
    const userId = url.searchParams.get("user_id")?.trim();
    if (!gameId) {
      const hasBinding = Boolean(getRulesEngineBinding());
      return jsonResponse({
        ok: true,
        mode: hasBinding ? "service-binding:RULES_ENGINE" : "http",
        target: hasBinding
          ? "https://rules-engine.internal"
          : getRulesApiFallbackUrl(),
      });
    }

    const query = userId ? `?user_id=${encodeURIComponent(userId)}` : "";
    const upstream = await callRulesEngine(
      `/games/${encodeURIComponent(gameId)}${query}`,
      { method: "GET" }
    );
    const wsUrl = buildWebSocketUrl(gameId);
    return relayUpstream(upstream, wsUrl ? { ws_url: wsUrl } : undefined);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return jsonResponse({ error: message }, 500);
  }
};

export const POST: APIRoute = async ({ request }) => {
  try {
    const requestUrl = new URL(request.url);
    const payload = (await request.json()) as TurnActionPayload;
    const headers = { "Content-Type": "application/json" };

    if (payload.action === "create") {
      const upstream = await callRulesEngine("/games", {
        method: "POST",
        headers,
        body: JSON.stringify(payload.initial_state ?? {}),
      });
      const text = await upstream.text();
      if (!upstream.ok) {
        try {
          return jsonResponse(JSON.parse(text), upstream.status);
        } catch {
          return jsonResponse({ error: text || "Upstream error" }, upstream.status);
        }
      }
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        const createdId = normalizeGameId(
          typeof parsed.game_id === "string" ? parsed.game_id : ""
        );
        const wsUrl = createdId ? buildWebSocketUrl(createdId) : undefined;
        return jsonResponse(
          wsUrl ? { ...parsed, ws_url: wsUrl } : parsed,
          upstream.status
        );
      } catch {
        return new Response(text, {
          status: upstream.status,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    const gameId = normalizeGameId(payload.game_id);
    if (!gameId) {
      return jsonResponse({ error: "game_id is required" }, 400);
    }

    const wsUrl = buildWebSocketUrl(gameId);
    const wsExtra = wsUrl ? { ws_url: wsUrl } : undefined;

    if (payload.action === "join") {
      return handleJoin(requestUrl, payload, gameId, headers);
    }

    if (payload.action === "roster" || payload.action === "sync_roster") {
      return handleRosterSync(requestUrl, payload, gameId, headers);
    }

    if (payload.action === "unclaim" || payload.action === "release") {
      return handleUnclaim(requestUrl, payload, gameId, headers);
    }

    if (payload.action === "narrative") {
      const narrativeText = (payload.narrative ?? "").trim();
      if (!narrativeText) {
        return jsonResponse({ error: "narrative is required" }, 400);
      }
      const upstream = await callRulesEngine(
        `/games/${encodeURIComponent(gameId)}/narrative`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ narrative: narrativeText }),
        }
      );
      return relayUpstream(upstream, wsExtra);
    }

    const turnBody = {
      actor_user_id: payload.actor_user_id ?? null,
      action_index: payload.action_index ?? 0,
      target_index: payload.target_index ?? 0,
      combatants: payload.combatants ?? null,
      pc_cue: payload.pc_cue?.trim() || null,
      monster_cue: payload.monster_cue?.trim() || null,
    };

    const upstream = await callRulesEngine(
      `/games/${encodeURIComponent(gameId)}/resolve-turn`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(turnBody),
      }
    );
    return relayUpstream(upstream, wsExtra);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return jsonResponse({ error: message }, 500);
  }
};
