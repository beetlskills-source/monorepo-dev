import type {
  CombatantSpec,
  CombatantState,
  RosterCharacterSelection,
  SessionMemberRecord,
} from "./apis/turn";

/**
 * Metadata describing the most recent state-mutating action. Persisted server-side
 * and relayed in every `state_sync` frame so all clients can react to actions
 * (claim, join, resolve-turn, ...) without re-deriving them from diffs.
 */
export interface SessionActionMeta {
  type: string;
  actorUserId?: string;
  summary?: string;
  at?: number;
}

/** Metadata describing the most recently resolved turn, shared with all clients. */
export interface SessionTurnMeta {
  roundNumber?: number;
  turnIndex?: number;
  status?: string;
  actorName?: string;
  targetName?: string;
  events?: string[];
  at?: number;
}

/**
 * Normalized session snapshot — the single source of truth every UI panel reads
 * from or subscribes to. WebSocket `state_sync` / `roster_update` frames and
 * turn-resolution responses are all funneled through {@link applySessionState}
 * so panels never have to normalize raw payloads themselves.
 */
export interface SessionStateSnapshot {
  gameId: string;
  role: string;
  roleName: string;
  mode: string;
  actorUserId: string;
  status: string;
  specs: CombatantSpec[];
  states: CombatantState[];
  claimed_pcs: RosterCharacterSelection[];
  active_npcs: RosterCharacterSelection[];
  narrative_entries: string[];
  round_number: number;
  max_rounds: number;
  turn_index: number;
  turn_order_ids: string[];
  encounter_id: string;
  encounter_name: string;
  encounter_level: number;
  members: Record<string, SessionMemberRecord>;
  last_action?: SessionActionMeta;
  last_turn?: SessionTurnMeta;
}

/** Partial snapshot patch. Unknown keys are ignored by the normalizer. */
export type SessionStatePatch = Partial<SessionStateSnapshot> & Record<string, unknown>;

type Listener = (snapshot: SessionStateSnapshot) => void;

function emptySnapshot(): SessionStateSnapshot {
  return {
    gameId: "",
    role: "guest",
    roleName: "Guest",
    mode: "gm",
    actorUserId: "",
    status: "LOBBY",
    specs: [],
    states: [],
    claimed_pcs: [],
    active_npcs: [],
    narrative_entries: [],
    round_number: 1,
    max_rounds: 10,
    turn_index: 0,
    turn_order_ids: [],
    encounter_id: "",
    encounter_name: "",
    encounter_level: 0,
    members: {},
  };
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string");
}

function normalizeRosterList(raw: unknown): RosterCharacterSelection[] {
  if (!Array.isArray(raw)) return [];
  const byId = new Map<string, RosterCharacterSelection>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!id || !name) continue;
    const claimedBy =
      typeof entry.claimedBy === "string" && entry.claimedBy.trim()
        ? entry.claimedBy.trim()
        : undefined;
    byId.set(id, { id, name, claimedBy });
  }
  return Array.from(byId.values());
}

function normalizeMembersMap(raw: unknown): Record<string, SessionMemberRecord> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, SessionMemberRecord> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    out[key] = {
      display_name: typeof entry.display_name === "string" ? entry.display_name : undefined,
      role: typeof entry.role === "string" ? entry.role : undefined,
      combatant_ids: Array.isArray(entry.combatant_ids)
        ? entry.combatant_ids.filter((id): id is string => typeof id === "string")
        : undefined,
    };
  }
  return out;
}

let snapshot: SessionStateSnapshot = emptySnapshot();
const listeners = new Set<Listener>();

/** Read the current normalized snapshot. */
export function getSessionState(): SessionStateSnapshot {
  return snapshot;
}

/** Subscribe to every normalized snapshot update. Returns an unsubscribe handle. */
export function subscribeSessionState(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Drop all session state (used when returning to the lobby). */
export function resetSessionState(): void {
  snapshot = emptySnapshot();
}

/**
 * The single dispatcher for session state. Merges a patch into the current
 * snapshot, normalizes roster/narrative arrays, notifies subscribers, and
 * re-emits the `rpg:session-state` CustomEvent so legacy panels keep working.
 */
export function applySessionState(patch: SessionStatePatch): SessionStateSnapshot {
  const next: SessionStateSnapshot = { ...snapshot };

  if (typeof patch.gameId === "string") next.gameId = patch.gameId;
  if (typeof patch.role === "string") next.role = patch.role;
  if (typeof patch.roleName === "string") next.roleName = patch.roleName;
  if (typeof patch.mode === "string") next.mode = patch.mode;
  if (typeof patch.actorUserId === "string") next.actorUserId = patch.actorUserId;
  if (typeof patch.status === "string") next.status = patch.status;
  if (Array.isArray(patch.specs)) next.specs = patch.specs;
  if (Array.isArray(patch.states)) next.states = patch.states;
  if ("claimed_pcs" in patch) next.claimed_pcs = normalizeRosterList(patch.claimed_pcs);
  if ("active_npcs" in patch) next.active_npcs = normalizeRosterList(patch.active_npcs);
  if ("narrative_entries" in patch) {
    next.narrative_entries = normalizeStringArray(patch.narrative_entries);
  }
  if (typeof patch.round_number === "number") next.round_number = patch.round_number;
  if (typeof patch.max_rounds === "number") next.max_rounds = patch.max_rounds;
  if (typeof patch.turn_index === "number") next.turn_index = patch.turn_index;
  if (Array.isArray(patch.turn_order_ids)) {
    next.turn_order_ids = normalizeStringArray(patch.turn_order_ids);
  }
  if (typeof patch.encounter_id === "string") next.encounter_id = patch.encounter_id;
  if (typeof patch.encounter_name === "string") next.encounter_name = patch.encounter_name;
  if (typeof patch.encounter_level === "number") next.encounter_level = patch.encounter_level;
  if ("members" in patch) next.members = normalizeMembersMap(patch.members);
  if (patch.last_action && typeof patch.last_action === "object") {
    next.last_action = patch.last_action;
  }
  if (patch.last_turn && typeof patch.last_turn === "object") {
    next.last_turn = patch.last_turn;
  }

  snapshot = next;

  for (const listener of listeners) {
    try {
      listener(snapshot);
    } catch {
      // A misbehaving subscriber must not break the fan-out to the others.
    }
  }

  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("rpg:session-state", { detail: snapshot }));
  }

  return snapshot;
}
