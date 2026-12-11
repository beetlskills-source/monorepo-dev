import { getScenarios, type EncounterScenario } from "../data/scenarios";
import type { CombatantSpec, RosterCharacterSelection } from "./apis/turn";
import { getCombatantSpriteUrl } from "./combatantSprites";
import { initCombatSession } from "./combatSession";
import { rollD20 } from "./dice";
import {
  applySessionState,
  getSessionState,
  resetSessionState,
  subscribeSessionState,
} from "./sessionStore";

export type SessionMode = "gm" | "player";
export type EffectiveRole = "Guest" | "Host" | "Player";

export interface CharacterEntry {
  id: string;
  name: string;
  claimedBy?: string;
}

export interface SessionIdentityPatch {
  gameId?: string;
  gmUserId?: string;
  actorUserId?: string;
  mode?: SessionMode;
  syncUrl?: boolean;
  revealClaimSection?: boolean;
}

export interface GameSessionSnapshot {
  mode: SessionMode;
  gameId: string;
  gmUserId: string;
  actorUserId: string;
  roleName: EffectiveRole;
  isGameMaster: boolean;
  hasSession: boolean;
  claimSectionRevealed: boolean;
  specs: CombatantSpec[];
  claimed_pcs: CharacterEntry[];
  active_npcs: CharacterEntry[];
  encounterId: string;
  encounterName: string;
}

export interface GameSessionController {
  getSnapshot: () => GameSessionSnapshot;
  getMode: () => SessionMode;
  setMode: (mode: SessionMode, options?: { focusInput?: boolean; clearMessage?: boolean }) => void;
  getGameId: () => string;
  getGmUserId: () => string;
  getActorUserId: () => string;
  setSessionIdentity: (patch: SessionIdentityPatch, specs?: readonly CombatantSpec[]) => void;
  clearSessionIdentity: (options?: { statusMessage?: string; syncUrl?: boolean }) => void;
  setSessionMessage: (message: string) => void;
  revealClaimSection: () => void;
  getUrlSessionCode: () => string;
  isGameMaster: () => boolean;
  getCurrentRoleName: (specs?: readonly CombatantSpec[]) => EffectiveRole;
  getClaimedCharacterNames: (specs: readonly CombatantSpec[]) => string[];
  getSelectedPcIds: () => string[];
  getSelectedNpcIds: () => string[];
  isCombatantSelected: (combatant: {
    id: string;
    role?: string;
    owner_user_id?: string | null;
  }) => boolean;
  removeCharacterFromRoster: (
    combatantId: string,
    kind?: "pc" | "npc",
    options?: { syncBackend?: boolean; unclaimUserId?: string }
  ) => void;
  getSelectedScenario: () => EncounterScenario;
  inferEncounterTitle: (specs?: readonly CombatantSpec[]) => string;
  syncTopSectionsUI: (params?: {
    specs?: readonly CombatantSpec[];
    encounterTitle?: string;
  }) => void;
  notifySessionState: (payload: Record<string, unknown>) => void;
}

let sessionInitialized = false;
let appInitialized = false;
let sharedController: GameSessionController | null = null;

export function normalizeGameCode(value: string): string {
  return value.trim().toUpperCase();
}

export const normalizeCode = normalizeGameCode;

export function getUrlSessionCode(): string {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get("game_session") ?? params.get("game") ?? "";
  return normalizeGameCode(raw);
}

export function setUrlGameParam(gameId: string | null): void {
  const url = new URL(window.location.href);
  if (gameId) {
    url.searchParams.set("game_session", gameId);
    url.searchParams.delete("game");
  } else {
    url.searchParams.delete("game_session");
    url.searchParams.delete("game");
  }
  window.history.replaceState({}, "", url.toString());
}

export function createGameSessionController(): GameSessionController {
  const scenarios = getScenarios();

  const modeGmRadio = document.getElementById("mode-gm-radio") as HTMLInputElement | null;
  const modePlayerRadio = document.getElementById("mode-player-radio") as HTMLInputElement | null;
  const topHintText = document.getElementById("top-hint-text");
  const gmControlsRow = document.getElementById("gm-controls-row");
  const playerControlsRow = document.getElementById("player-controls-row");
  const sessionTaglinesRow = document.getElementById("session-taglines-row");
  const taglineRole = document.getElementById("tagline-role");
  const taglineGameId = document.getElementById("tagline-game-id");
  const scenarioSelect = document.getElementById("scenario-select") as HTMLSelectElement | null;
  const topGameIdInput = document.getElementById("top-game-id-input") as HTMLInputElement | null;
  const topSessionMessage = document.getElementById("top-session-message");
  const createGameBtn = document.getElementById("create-game-btn") as HTMLButtonElement | null;
  const joinModeBtn = document.getElementById("join-mode-btn") as HTMLButtonElement | null;

  // Claim Characters section DOM references
  const claimCharactersSection = document.getElementById("claim-characters-section");
  const tabPc = document.getElementById("tab-pc") as HTMLButtonElement | null;
  const tabNpc = document.getElementById("tab-npc") as HTMLButtonElement | null;
  const panelPc = document.getElementById("panel-pc");
  const panelNpc = document.getElementById("panel-npc");
  const pcClaimedList = document.getElementById("pc-claimed-list");
  const pcSelect = document.getElementById("pc-select") as HTMLSelectElement | null;
  const pcAddBtn = document.getElementById("pc-add-btn") as HTMLButtonElement | null;
  const npcClaimedList = document.getElementById("npc-claimed-list");
  const npcSelect = document.getElementById("npc-select") as HTMLSelectElement | null;
  const npcAddBtn = document.getElementById("npc-add-btn") as HTMLButtonElement | null;
  const npcPickerControls = document.getElementById("npc-picker-controls");

  let selectedMode: SessionMode = "gm";
  let gameId = "";
  let gmUserId = "";
  let actorUserId = "";
  let latestSpecs: CombatantSpec[] = [];
  let claimSectionRevealed = Boolean(getUrlSessionCode());

  let activeTab: "pc" | "npc" = "pc";
  let claimedPCs: CharacterEntry[] = [];
  let availablePCs: CharacterEntry[] = [];
  let activeNPCs: CharacterEntry[] = [];
  let availableNPCs: CharacterEntry[] = [];
  let removedCombatantIds: Set<string> = new Set();
  let hasExplicitRosterState = false;
  let lastRosterSourceKey = "";
  let isSyncingRoster = false;

  // Any non-player combatant role. Scenarios use "monster", but NPC/enemy
  // variants must be treated identically so enemy presence detection is robust.
  function isEnemyRole(role: string | undefined): boolean {
    const normalized = (role ?? "player").trim().toLowerCase();
    return normalized === "monster" || normalized === "npc" || normalized === "enemy";
  }

  function isNpcOrMonsterRole(role: string | undefined): boolean {
    return isEnemyRole(role);
  }

  function resolveEffectiveActorId(targetGameId: string = gameId): string {
    if (actorUserId) return actorUserId;
    const normalized = normalizeGameCode(targetGameId || topGameIdInput?.value || "");
    if (!normalized) return "";
    const stored = sessionStorage.getItem(`dnd_actor_${normalized}`) ?? "";
    if (stored) {
      actorUserId = stored;
    }
    return actorUserId;
  }

  function applyActorIdToSpecsAndClaims(nextActorId: string, targetGameId: string = gameId): void {
    if (!nextActorId) return;
    actorUserId = nextActorId;
    const normalized = normalizeGameCode(targetGameId || topGameIdInput?.value || "");
    if (normalized) {
      sessionStorage.setItem(`dnd_actor_${normalized}`, nextActorId);
    }

    claimedPCs = claimedPCs
      .filter((pc) => !removedCombatantIds.has(pc.id))
      .map((pc) => ({
        ...pc,
        claimedBy:
          !pc.claimedBy ||
          pc.claimedBy === "Player" ||
          pc.claimedBy.startsWith("player_") ||
          pc.claimedBy === nextActorId
            ? nextActorId
            : pc.claimedBy,
      }));

    if (latestSpecs.length > 0) {
      latestSpecs = latestSpecs.map((spec) => {
        if (removedCombatantIds.has(spec.id)) {
          return { ...spec, owner_user_id: null };
        }
        if (isNpcOrMonsterRole(spec.role)) return spec;
        const matchedClaim = claimedPCs.find((pc) => pc.id === spec.id);
        if (matchedClaim && matchedClaim.claimedBy === nextActorId) {
          return { ...spec, owner_user_id: nextActorId };
        }
        return spec;
      });
    }
  }

  function isClaimedByCurrentUser(pc: CharacterEntry, spec?: CombatantSpec): boolean {
    if (removedCombatantIds.has(pc.id)) return false;
    const activeActorId = resolveEffectiveActorId(gameId);
    if (activeActorId) {
      if (pc.claimedBy === activeActorId) return true;
      if (
        spec?.owner_user_id === activeActorId &&
        (!pc.claimedBy || pc.claimedBy === "Player" || pc.claimedBy.startsWith("player_"))
      ) {
        return true;
      }
      return false;
    }
    return pc.claimedBy === "Player" || pc.claimedBy === "Host";
  }

  function sanitizeEntries(
    raw: unknown,
    options?: { ignoreRemovedIds?: boolean }
  ): CharacterEntry[] {
    if (!Array.isArray(raw)) return [];
    const result: CharacterEntry[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      const name = typeof entry.name === "string" ? entry.name.trim() : "";
      if (!id || !name) continue;
      if (!options?.ignoreRemovedIds && removedCombatantIds.has(id)) continue;
      const claimedBy =
        typeof entry.claimedBy === "string" && entry.claimedBy.trim()
          ? entry.claimedBy.trim()
          : undefined;
      result.push({ id, name, claimedBy });
    }
    return result;
  }

  function dispatchRosterUpdated(activeGameId?: string): void {
    const targetId = normalizeGameCode(activeGameId || gameId || topGameIdInput?.value || "");
    window.dispatchEvent(
      new CustomEvent("rpg:roster-updated", {
        detail: {
          gameId: targetId,
          claimed_pcs: claimedPCs,
          active_npcs: activeNPCs,
          claimedPCs,
          activeNPCs,
          specs: latestSpecs,
        },
      })
    );
  }

  function emitRosterBroadcast(activeGameId?: string): void {
    const targetId = normalizeGameCode(activeGameId || gameId || topGameIdInput?.value || "");
    window.dispatchEvent(
      new CustomEvent("rpg:roster-broadcast", {
        detail: {
          gameId: targetId,
          claimed_pcs: claimedPCs,
          active_npcs: activeNPCs,
          specs: latestSpecs,
        },
      })
    );
  }

  function buildRosterFromSpecs(sourceSpecs: readonly CombatantSpec[]): {
    pcs: CharacterEntry[];
    npcs: CharacterEntry[];
    claimedFromSpecs: CharacterEntry[];
    activeNpcsFromSpecs: CharacterEntry[];
  } {
    const pcs: CharacterEntry[] = [];
    const npcs: CharacterEntry[] = [];
    const claimedFromSpecs: CharacterEntry[] = [];
    const activeNpcsFromSpecs: CharacterEntry[] = [];

    for (const c of sourceSpecs) {
      const isRemoved = removedCombatantIds.has(c.id);
      if (isNpcOrMonsterRole(c.role)) {
        npcs.push({ id: c.id, name: c.name });
        if (!isRemoved && c.owner_user_id) {
          activeNpcsFromSpecs.push({
            id: c.id,
            name: c.name,
            claimedBy: c.owner_user_id,
          });
        }
      } else {
        pcs.push({ id: c.id, name: c.name });
        if (!isRemoved && c.owner_user_id) {
          claimedFromSpecs.push({
            id: c.id,
            name: c.name,
            claimedBy: c.owner_user_id,
          });
        }
      }
    }

    return { pcs, npcs, claimedFromSpecs, activeNpcsFromSpecs };
  }

  function syncRosterWithSource(sourceSpecs?: readonly CombatantSpec[]): void {
    const scenario = getSelectedScenario();
    const effectiveSpecs =
      sourceSpecs && sourceSpecs.length > 0 ? sourceSpecs : scenario?.combatants ?? [];
    const sourceKey = `${scenario?.id ?? ""}|${Array.from(removedCombatantIds).join(",")}|${effectiveSpecs
      .map((c) => `${c.id}:${c.name}:${c.role ?? "player"}:${c.owner_user_id ?? ""}`)
      .join(",")}`;

    if (sourceKey === lastRosterSourceKey) return;
    lastRosterSourceKey = sourceKey;

    const { pcs, npcs, claimedFromSpecs, activeNpcsFromSpecs } =
      buildRosterFromSpecs(effectiveSpecs);
    availablePCs = pcs;
    availableNPCs = npcs;

    const validPcIds = new Set(pcs.map((p) => p.id));
    const validNpcIds = new Set(npcs.map((n) => n.id));

    const mergedPcs = new Map<string, CharacterEntry>();
    for (const existing of claimedPCs) {
      if (validPcIds.has(existing.id) && !removedCombatantIds.has(existing.id)) {
        mergedPcs.set(existing.id, existing);
      }
    }
    if (!hasExplicitRosterState) {
      for (const serverClaimed of claimedFromSpecs) {
        if (validPcIds.has(serverClaimed.id) && !removedCombatantIds.has(serverClaimed.id)) {
          const prev = mergedPcs.get(serverClaimed.id);
          mergedPcs.set(serverClaimed.id, {
            ...prev,
            ...serverClaimed,
            claimedBy: serverClaimed.claimedBy ?? prev?.claimedBy,
          });
        }
      }
    }
    claimedPCs = Array.from(mergedPcs.values());

    const mergedNpcs = new Map<string, CharacterEntry>();
    for (const existing of activeNPCs) {
      if (validNpcIds.has(existing.id) && !removedCombatantIds.has(existing.id)) {
        mergedNpcs.set(existing.id, existing);
      }
    }
    if (!hasExplicitRosterState) {
      for (const serverNpc of activeNpcsFromSpecs) {
        if (validNpcIds.has(serverNpc.id) && !removedCombatantIds.has(serverNpc.id)) {
          mergedNpcs.set(serverNpc.id, {
            ...mergedNpcs.get(serverNpc.id),
            ...serverNpc,
          });
        }
      }
    }
    activeNPCs = Array.from(mergedNpcs.values());
  }

  async function persistRosterToBackend(): Promise<void> {
    const activeGameId = normalizeGameCode(gameId || topGameIdInput?.value || "");
    if (!activeGameId || isSyncingRoster) return;

    const effectiveActorId = resolveEffectiveActorId(activeGameId);

    isSyncingRoster = true;
    try {
      let memberActorId = effectiveActorId;

      if (!memberActorId || memberActorId.startsWith("player_")) {
        const joinRes = await fetch("/apis/turn", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "join",
            game_id: activeGameId,
            user_id: memberActorId || undefined,
          }),
        });

        if (joinRes.ok) {
          const joinData = (await joinRes.json()) as {
            user_id?: string;
            actor_user_id?: string;
            member_id?: string;
          };
          const joinedId =
            (typeof joinData.user_id === "string" && joinData.user_id.trim()) ||
            (typeof joinData.actor_user_id === "string" && joinData.actor_user_id.trim()) ||
            (typeof joinData.member_id === "string" && joinData.member_id.trim()) ||
            "";
          if (joinedId) {
            memberActorId = joinedId;
            actorUserId = joinedId;
            sessionStorage.setItem(`dnd_actor_${activeGameId}`, joinedId);
            applyActorIdToSpecsAndClaims(joinedId, activeGameId);
          }
        }
      }

      const claimedPayload: RosterCharacterSelection[] = claimedPCs
        .filter((pc) => !removedCombatantIds.has(pc.id))
        .map((pc) => ({
          id: pc.id,
          name: pc.name,
          claimedBy:
            !pc.claimedBy || pc.claimedBy === "Player" || pc.claimedBy.startsWith("player_")
              ? memberActorId || pc.claimedBy
              : pc.claimedBy,
        }));
      const activeNpcPayload: RosterCharacterSelection[] = activeNPCs
        .filter((npc) => !removedCombatantIds.has(npc.id))
        .map((npc) => ({
          id: npc.id,
          name: npc.name,
          claimedBy: npc.claimedBy ?? (gmUserId || "gm"),
        }));

      const res = await fetch("/apis/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "roster",
          game_id: activeGameId,
          actor_user_id: memberActorId || undefined,
          claimed_pcs: claimedPayload,
          active_npcs: activeNpcPayload,
          combatants: latestSpecs.length > 0 ? latestSpecs : undefined,
        }),
      });

      if (res.ok) {
        const data = (await res.json()) as {
          user_id?: string;
          actor_user_id?: string;
          state?: {
            combatants?: CombatantSpec[];
            claimed_pcs?: RosterCharacterSelection[];
            active_npcs?: RosterCharacterSelection[];
          };
        };

        const returnedActorId =
          (typeof data.user_id === "string" && data.user_id.trim()) ||
          (typeof data.actor_user_id === "string" && data.actor_user_id.trim()) ||
          memberActorId;

        if (returnedActorId) {
          actorUserId = returnedActorId;
          sessionStorage.setItem(`dnd_actor_${activeGameId}`, returnedActorId);
          applyActorIdToSpecsAndClaims(returnedActorId, activeGameId);
        }

        if (data.state) {
          if (Array.isArray(data.state.claimed_pcs)) {
            claimedPCs = sanitizeEntries(data.state.claimed_pcs);
          }
          if (Array.isArray(data.state.active_npcs)) {
            activeNPCs = sanitizeEntries(data.state.active_npcs);
          }
          if (Array.isArray(data.state.combatants) && data.state.combatants.length > 0) {
            latestSpecs = data.state.combatants.map((spec) =>
              removedCombatantIds.has(spec.id) ? { ...spec, owner_user_id: null } : spec
            );
          }
          if (returnedActorId) {
            applyActorIdToSpecsAndClaims(returnedActorId, activeGameId);
          }
          hasExplicitRosterState = true;
        }

        renderClaimCharactersPanel();
        syncTopSectionsUI({ specs: latestSpecs });
        dispatchRosterUpdated(activeGameId);
        emitRosterBroadcast(activeGameId);
        notifySessionState({
          specs: latestSpecs,
          claimed_pcs: claimedPCs,
          active_npcs: activeNPCs,
        });
      }
    } catch {
      // Keep optimistic UI state; WebSocket sync will reconcile when connected
    } finally {
      isSyncingRoster = false;
    }
  }

  function removeCharacterFromRoster(
    combatantId: string,
    kind?: "pc" | "npc",
    options?: { syncBackend?: boolean; unclaimUserId?: string }
  ): void {
    const cleanId = combatantId.trim();
    if (!cleanId) return;

    const spec = latestSpecs.find((s) => s.id === cleanId);
    const inferredKind: "pc" | "npc" =
      kind ?? (isNpcOrMonsterRole(spec?.role) ? "npc" : "pc");

    const previousPc = claimedPCs.find((pc) => pc.id === cleanId);
    const previousNpc = activeNPCs.find((npc) => npc.id === cleanId);

    removedCombatantIds.add(cleanId);
    hasExplicitRosterState = true;

    if (inferredKind === "pc") {
      claimedPCs = claimedPCs.filter((pc) => pc.id !== cleanId);
      if (spec && !availablePCs.some((item) => item.id === cleanId)) {
        availablePCs.push({ id: spec.id, name: spec.name });
      } else if (previousPc && !availablePCs.some((item) => item.id === cleanId)) {
        availablePCs.push({ id: previousPc.id, name: previousPc.name });
      }
    } else {
      activeNPCs = activeNPCs.filter((npc) => npc.id !== cleanId);
      if (spec && !availableNPCs.some((item) => item.id === cleanId)) {
        availableNPCs.push({ id: spec.id, name: spec.name });
      } else if (previousNpc && !availableNPCs.some((item) => item.id === cleanId)) {
        availableNPCs.push({ id: previousNpc.id, name: previousNpc.name });
      }
    }

    if (latestSpecs.length > 0) {
      latestSpecs = latestSpecs.map((item) =>
        item.id === cleanId
          ? {
              ...item,
              owner_user_id: null,
              controllers: [],
            }
          : item
      );
    }

    lastRosterSourceKey = "";
    renderClaimCharactersPanel();
    syncTopSectionsUI({ specs: latestSpecs });
    dispatchRosterUpdated();
    emitRosterBroadcast();
    notifySessionState({
      specs: latestSpecs,
      claimed_pcs: claimedPCs,
      active_npcs: activeNPCs,
    });

    if (options?.syncBackend !== false) {
      void persistRosterToBackend();
    }
  }

  function isGameMaster(): boolean {
    const activeActorId = resolveEffectiveActorId(gameId);
    return Boolean(activeActorId && gmUserId && activeActorId === gmUserId);
  }

  function getCurrentRoleName(specs: readonly CombatantSpec[] = latestSpecs): EffectiveRole {
    if (!gameId) return "Guest";
    const activeActorId = resolveEffectiveActorId(gameId);
    if (activeActorId && gmUserId && activeActorId === gmUserId) return "Host";
    const hasClaimedCharacter =
      claimedPCs.some(
        (pc) =>
          !removedCombatantIds.has(pc.id) &&
          ((activeActorId && pc.claimedBy === activeActorId) ||
            (!activeActorId && Boolean(pc.claimedBy)))
      ) ||
      specs.some((c) => {
        if (removedCombatantIds.has(c.id)) return false;
        if (isNpcOrMonsterRole(c.role)) return false;
        return Boolean(activeActorId && c.owner_user_id === activeActorId);
      });
    return hasClaimedCharacter ? "Player" : "Guest";
  }

  function getClaimedCharacterNames(specs: readonly CombatantSpec[]): string[] {
    const specById = new Map(specs.map((s) => [s.id, s]));
    const names = new Set<string>();

    for (const pc of claimedPCs) {
      if (removedCombatantIds.has(pc.id)) continue;
      const spec = specById.get(pc.id);
      if (spec && isNpcOrMonsterRole(spec.role)) continue;
      if (isClaimedByCurrentUser(pc, spec)) {
        names.add(spec?.name ?? pc.name);
      }
    }

    if (names.size > 0) {
      return Array.from(names);
    }

    const activeActorId = resolveEffectiveActorId(gameId);
    if (!activeActorId) return [];

    return specs
      .filter(
        (c) =>
          !removedCombatantIds.has(c.id) &&
          !isNpcOrMonsterRole(c.role) &&
          c.owner_user_id === activeActorId
      )
      .map((c) => c.name);
  }

  function getSelectedPcIds(): string[] {
    return claimedPCs
      .filter((pc) => !removedCombatantIds.has(pc.id))
      .map((pc) => pc.id);
  }

  function getSelectedNpcIds(): string[] {
    return activeNPCs
      .filter((npc) => !removedCombatantIds.has(npc.id))
      .map((npc) => npc.id);
  }

  function isCombatantSelected(combatant: {
    id: string;
    role?: string;
    owner_user_id?: string | null;
  }): boolean {
    if (removedCombatantIds.has(combatant.id)) {
      return false;
    }

    // The normalized session snapshot is the authoritative roster. Consulting it
    // directly means a page refresh or a WebSocket `state_sync`/`roster_update`
    // clears the "Waiting for Enemy / NPC" banner immediately, even before the
    // local roster cache has been rehydrated from specs.
    const snapshot = getSessionState();
    const role = (combatant.role ?? "player").trim().toLowerCase();
    const snapshotPcIds = snapshot.claimed_pcs.map((pc) => pc.id);
    const snapshotNpcIds = snapshot.active_npcs.map((npc) => npc.id);

    if (snapshotPcIds.includes(combatant.id)) return true;
    if (snapshotNpcIds.includes(combatant.id)) return true;

    if (isEnemyRole(role)) {
      if (activeNPCs.some((npc) => npc.id === combatant.id)) return true;
      const spec = latestSpecs.find((c) => c.id === combatant.id);
      if (spec?.owner_user_id) return true;
      if (snapshotNpcIds.length > 0 || activeNPCs.length > 0) return false;
      return !hasExplicitRosterState;
    }

    if (claimedPCs.some((pc) => pc.id === combatant.id)) return true;
    if (combatant.owner_user_id) return true;
    if (snapshotPcIds.length > 0 || claimedPCs.length > 0) return false;
    return !hasExplicitRosterState;
  }

  function getSelectedScenario(): EncounterScenario {
    if (!scenarioSelect) return scenarios[0];
    return scenarios.find((s) => s.id === scenarioSelect.value) ?? scenarios[0];
  }

  function inferEncounterTitle(specs: readonly CombatantSpec[] = latestSpecs): string {
    if (selectedMode === "gm") {
      return getSelectedScenario().title;
    }
    const specIds = new Set(specs.map((c) => c.id));
    if (specIds.size > 0) {
      const matched = scenarios.find(
        (s) => s.combatants.every((c) => specIds.has(c.id)) && s.combatants.length === specIds.size
      );
      if (matched) return matched.title;
    }
    return getSelectedScenario().title;
  }

  function setActiveTab(nextTab: "pc" | "npc"): void {
    activeTab = nextTab;
    const isPc = activeTab === "pc";

    // Roving tabindex: only the selected tab is in the tab order, matching the
    // WAI-ARIA tabs pattern so arrow keys move between tabs.
    tabPc?.classList.toggle("is-active", isPc);
    tabPc?.setAttribute("aria-selected", String(isPc));
    tabPc?.setAttribute("tabindex", isPc ? "0" : "-1");
    panelPc?.classList.toggle("is-hidden", !isPc);

    tabNpc?.classList.toggle("is-active", !isPc);
    tabNpc?.setAttribute("aria-selected", String(!isPc));
    tabNpc?.setAttribute("tabindex", isPc ? "-1" : "0");
    panelNpc?.classList.toggle("is-hidden", isPc);
  }

  function handleTabKeydown(event: KeyboardEvent): void {
    const key = event.key;
    if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") {
      return;
    }
    event.preventDefault();
    const nextTab: "pc" | "npc" =
      key === "Home" ? "pc" : key === "End" ? "npc" : activeTab === "pc" ? "npc" : "pc";
    setActiveTab(nextTab);
    (nextTab === "pc" ? tabPc : tabNpc)?.focus();
  }

  function findSpecById(id: string): CombatantSpec | undefined {
    return latestSpecs.find((s) => s.id === id);
  }

  function combatantInitFor(id: string): number {
    const liveState = getSessionState().states.find((s) => s.id === id);
    const init = liveState?.initiative ?? findSpecById(id)?.initiative;
    return typeof init === "number" ? init : 0;
  }

  function combatantHpLabel(id: string): string {
    const liveState = getSessionState().states.find((s) => s.id === id);
    const spec = findSpecById(id);
    const maxHp = liveState?.max_hp ?? spec?.max_hp ?? 0;
    if (!maxHp) return "";
    const currentHp =
      typeof liveState?.current_hp === "number"
        ? liveState.current_hp
        : typeof spec?.current_hp === "number"
          ? spec.current_hp
          : maxHp;
    return `${Math.max(0, currentHp)}/${maxHp}`;
  }

  // Initiative-sorted order: highest `init` first, with a deterministic
  // name/id tie-breaker so every client renders the pills in the same order.
  function sortEntriesByInitiative(entries: CharacterEntry[]): CharacterEntry[] {
    return [...entries].sort((a, b) => {
      const initDiff = combatantInitFor(b.id) - combatantInitFor(a.id);
      if (initDiff !== 0) return initDiff;
      const nameDiff = a.name.localeCompare(b.name);
      if (nameDiff !== 0) return nameDiff;
      return a.id.localeCompare(b.id);
    });
  }

  function abilityModifier(score: number | undefined): number {
    const safeScore = typeof score === "number" && !Number.isNaN(score) ? score : 10;
    return Math.floor((safeScore - 10) / 2);
  }

  // Announce a freshly added character's initiative so the animated roll modal
  // can show the `1d20 + DEX = Init` calculation and its slot in the order.
  function emitInitiativeRoll(entry: CharacterEntry): void {
    const spec = findSpecById(entry.id);
    const dexMod = abilityModifier(spec?.ability_scores?.DEX);
    const storedInit = spec?.initiative;
    const total = typeof storedInit === "number" ? storedInit : rollD20() + dexMod;
    // Derive the d20 face from the stored total so the modal calculation
    // matches the initiative the character actually slots in with.
    let d20 = total - dexMod;
    if (d20 < 1 || d20 > 20) d20 = rollD20();
    const ordered = sortEntriesByInitiative([
      ...claimedPCs.filter((pc) => !removedCombatantIds.has(pc.id)),
      ...activeNPCs.filter((npc) => !removedCombatantIds.has(npc.id)),
    ]);
    const slotIndex = ordered.findIndex((c) => c.id === entry.id);
    window.dispatchEvent(
      new CustomEvent("rpg:initiative-roll", {
        detail: {
          name: entry.name,
          spriteUrl: getCombatantSpriteUrl(entry.name, spec?.role),
          d20,
          dexMod,
          total,
          slotIndex: slotIndex >= 0 ? slotIndex + 1 : ordered.length,
          totalCount: ordered.length,
        },
      })
    );
  }

  function buildChipIcon(
    entry: CharacterEntry,
    spec: CombatantSpec | undefined
  ): HTMLImageElement {
    const icon = document.createElement("img");
    icon.className = "claimed-character-chip-icon";
    icon.src = getCombatantSpriteUrl(entry.name, spec?.role);
    icon.alt = "";
    icon.dataset.charInfoId = entry.id;
    icon.tabIndex = 0;
    icon.setAttribute("role", "button");
    icon.title = `View details for ${entry.name}`;
    return icon;
  }

  function renderClaimedPCs(): void {
    const targetList =
      (document.getElementById("pc-claimed-list") as HTMLElement | null) ?? pcClaimedList;
    if (!targetList) return;
    targetList.innerHTML = "";

    const visiblePcs: CharacterEntry[] = claimedPCs.filter(
      (pc) => !removedCombatantIds.has(pc.id)
    );

    if (visiblePcs.length === 0 && latestSpecs.length > 0) {
      for (const spec of latestSpecs) {
        if (
          !removedCombatantIds.has(spec.id) &&
          !isNpcOrMonsterRole(spec.role) &&
          spec.owner_user_id
        ) {
          visiblePcs.push({
            id: spec.id,
            name: spec.name,
            claimedBy: spec.owner_user_id,
          });
        }
      }
    }

    if (visiblePcs.length === 0) {
      const empty = document.createElement("p");
      empty.className = "claim-empty-note";
      empty.textContent = "No player characters claimed yet.";
      targetList.appendChild(empty);
      return;
    }

    const activeActorId = resolveEffectiveActorId(gameId);
    const host = isGameMaster();
    sortEntriesByInitiative(visiblePcs).forEach((pc) => {
      const chip = document.createElement("span");
      chip.className = "claimed-character-chip";
      chip.dataset.characterId = pc.id;

      const matchedSpec = findSpecById(pc.id);
      chip.appendChild(buildChipIcon(pc, matchedSpec));

      const nameSpan = document.createElement("span");
      nameSpan.className = "claimed-character-name";
      nameSpan.textContent = pc.name;
      chip.appendChild(nameSpan);

      const hpLabel = combatantHpLabel(pc.id);
      if (hpLabel) {
        const hpSpan = document.createElement("span");
        hpSpan.className = "claimed-character-hp";
        hpSpan.textContent = hpLabel;
        chip.appendChild(hpSpan);
      }

      const isMine = isClaimedByCurrentUser(pc, matchedSpec);
      const ownerLabel = isMine ? "You" : pc.claimedBy ? "Claimed" : "";

      if (ownerLabel) {
        const ownerSpan = document.createElement("span");
        ownerSpan.className = "claimed-character-owner";
        ownerSpan.textContent = `(${ownerLabel})`;
        chip.appendChild(ownerSpan);
      }

      const canRelease = host || !pc.claimedBy || isMine;
      if (canRelease) {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "claimed-character-remove";
        removeBtn.setAttribute("aria-label", `Release ${pc.name}`);
        removeBtn.textContent = "×";
        removeBtn.addEventListener("click", () => {
          removeCharacterFromRoster(pc.id, "pc", {
            syncBackend: true,
            unclaimUserId: pc.claimedBy || activeActorId,
          });
        });
        chip.appendChild(removeBtn);
      }

      targetList.appendChild(chip);
    });
  }

  function renderAvailablePCSelect(): void {
    if (!pcSelect || !pcAddBtn) return;

    const claimedIds = new Set(
      claimedPCs.filter((c) => !removedCombatantIds.has(c.id)).map((c) => c.id)
    );
    const selectablePCs = availablePCs.filter((c) => !claimedIds.has(c.id));

    pcSelect.innerHTML = "";
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent =
      selectablePCs.length > 0
        ? "-- Choose an available Player Character --"
        : "All Player Characters claimed";
    pcSelect.appendChild(placeholder);

    selectablePCs.forEach((pc) => {
      const opt = document.createElement("option");
      opt.value = pc.id;
      opt.textContent = pc.name;
      pcSelect.appendChild(opt);
    });

    const hasChoices = selectablePCs.length > 0;
    pcSelect.disabled = !hasChoices;
    pcAddBtn.disabled = !hasChoices;
  }

  function renderActiveNPCs(): void {
    if (!npcClaimedList) return;
    npcClaimedList.innerHTML = "";

    const visibleNpcs = activeNPCs.filter((npc) => !removedCombatantIds.has(npc.id));

    if (visibleNpcs.length === 0) {
      const empty = document.createElement("p");
      empty.className = "claim-empty-note";
      empty.textContent = "No Non-Player Characters active.";
      npcClaimedList.appendChild(empty);
      return;
    }

    const host = isGameMaster();
    sortEntriesByInitiative(visibleNpcs).forEach((npc) => {
      const chip = document.createElement("span");
      chip.className = "claimed-character-chip";
      chip.dataset.characterId = npc.id;

      const matchedSpec = findSpecById(npc.id);
      chip.appendChild(buildChipIcon(npc, matchedSpec));

      const nameSpan = document.createElement("span");
      nameSpan.className = "claimed-character-name";
      nameSpan.textContent = npc.name;
      chip.appendChild(nameSpan);

      const hpLabel = combatantHpLabel(npc.id);
      if (hpLabel) {
        const hpSpan = document.createElement("span");
        hpSpan.className = "claimed-character-hp";
        hpSpan.textContent = hpLabel;
        chip.appendChild(hpSpan);
      }

      const gmTag = document.createElement("span");
      gmTag.className = "claimed-character-owner";
      gmTag.textContent = "(Game Master)";
      chip.appendChild(gmTag);

      if (host) {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "claimed-character-remove";
        removeBtn.setAttribute("aria-label", `Remove ${npc.name}`);
        removeBtn.textContent = "×";
        removeBtn.addEventListener("click", () => {
          removeCharacterFromRoster(npc.id, "npc", {
            syncBackend: true,
          });
        });
        chip.appendChild(removeBtn);
      }

      npcClaimedList.appendChild(chip);
    });
  }

  function renderNpcControlsForRole(): void {
    if (!npcSelect || !npcAddBtn || !npcPickerControls) return;

    if (isGameMaster()) {
      npcSelect.classList.remove("is-hidden");
      npcAddBtn.classList.remove("is-hidden");

      const activeIds = new Set(
        activeNPCs.filter((n) => !removedCombatantIds.has(n.id)).map((n) => n.id)
      );
      const selectableNPCs = availableNPCs.filter((n) => !activeIds.has(n.id));

      npcSelect.innerHTML = "";
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent =
        selectableNPCs.length > 0
          ? "-- Choose a Non-Player Character --"
          : "All Non-Player Characters active";
      npcSelect.appendChild(placeholder);

      selectableNPCs.forEach((npc) => {
        const opt = document.createElement("option");
        opt.value = npc.id;
        opt.textContent = npc.name;
        npcSelect.appendChild(opt);
      });

      const hasChoices = selectableNPCs.length > 0;
      npcSelect.disabled = !hasChoices;
      npcAddBtn.disabled = !hasChoices;
    } else {
      npcSelect.classList.add("is-hidden");
      npcAddBtn.classList.add("is-hidden");
    }
  }

  function renderClaimCharactersPanel(): void {
    renderClaimedPCs();
    renderAvailablePCSelect();
    renderActiveNPCs();
    renderNpcControlsForRole();
  }

  function syncClaimCharactersVisibility(
    roleName: EffectiveRole,
    specs: readonly CombatantSpec[] = latestSpecs
  ): void {
    if (!claimCharactersSection) return;
    const shouldShow = claimSectionRevealed || Boolean(getUrlSessionCode());
    claimCharactersSection.dataset.role = shouldShow ? roleName.toLowerCase() : "none";
    claimCharactersSection.classList.toggle("is-hidden", !shouldShow);
    if (shouldShow) {
      syncRosterWithSource(specs);
      renderClaimCharactersPanel();
    }
  }

  function revealClaimSection(): void {
    claimSectionRevealed = true;
    syncRosterWithSource(latestSpecs);
    syncTopSectionsUI({ specs: latestSpecs });
    // Creating a game or joining with a Game ID should drop the compact/collapsed
    // view and show the top section and Claim Characters section fully expanded.
    // index.astro owns the collapse state and reacts to this decoupled event.
    window.dispatchEvent(new CustomEvent("rpg:expand-panels"));
  }

  function syncTopSectionsUI(params?: {
    specs?: readonly CombatantSpec[];
    encounterTitle?: string;
  }): void {
    if (params?.specs) {
      latestSpecs = params.specs.map((spec) =>
        removedCombatantIds.has(spec.id) ? { ...spec, owner_user_id: null } : spec
      );
    }
    const specs = params?.specs ?? latestSpecs;
    syncRosterWithSource(specs);

    const isGm = selectedMode === "gm";
    const hasSession = Boolean(gameId);
    const roleName = getCurrentRoleName(specs);

    if (modeGmRadio) modeGmRadio.checked = isGm;
    if (modePlayerRadio) modePlayerRadio.checked = !isGm;

    gmControlsRow?.classList.toggle("is-hidden", !isGm);
    playerControlsRow?.classList.toggle("is-hidden", isGm);

    if (topHintText) {
      topHintText.innerHTML = isGm
        ? "Choose an adventure and click <strong>Create Game</strong> to host a new encounter."
        : "Enter a 6-letter Game ID and click <strong>Join Game</strong>.";
    }

    sessionTaglinesRow?.classList.toggle("is-hidden", !hasSession);

    if (hasSession) {
      if (taglineRole) taglineRole.textContent = `Role: ${roleName}`;
      if (taglineGameId) {
        if (isGm) {
          taglineGameId.innerHTML = `Game ID: <strong>${gameId}</strong>`;
          taglineGameId.classList.remove("is-hidden");
        } else {
          taglineGameId.classList.add("is-hidden");
        }
      }
    } else if (taglineGameId) {
      taglineGameId.classList.add("is-hidden");
    }

    // NOTE: `#tagline-encounter` is written solely by TopSessionHeader.astro so
    // the Host's synced adventure title (session state `encounter_name`) always
    // wins over each client's local scenario default (see Feature 3).

    syncClaimCharactersVisibility(roleName, specs);
  }

  function setMode(
    mode: SessionMode,
    options?: { focusInput?: boolean; clearMessage?: boolean }
  ): void {
    const modeChanged = selectedMode !== mode;
    selectedMode = mode;
    if (options?.clearMessage !== false && modeChanged && topSessionMessage) {
      topSessionMessage.textContent = "";
    }
    syncTopSectionsUI();
    if (mode === "player" && !gameId && options?.focusInput) {
      topGameIdInput?.focus();
    }
  }

  function setSessionIdentity(patch: SessionIdentityPatch, specs?: readonly CombatantSpec[]): void {
    if (specs) {
      latestSpecs = specs.map((spec) =>
        removedCombatantIds.has(spec.id) ? { ...spec, owner_user_id: null } : spec
      );
      lastRosterSourceKey = "";
    }
    if (patch.revealClaimSection) {
      claimSectionRevealed = true;
    }
    if (patch.gameId !== undefined) {
      const normalized = normalizeGameCode(patch.gameId);
      if (normalized !== gameId) {
        removedCombatantIds.clear();
        hasExplicitRosterState = false;
      }
      gameId = normalized;
      if (topGameIdInput && gameId) {
        topGameIdInput.value = gameId;
      }
      if (patch.syncUrl !== false) {
        setUrlGameParam(gameId || null);
      }
      if (gameId && !actorUserId) {
        resolveEffectiveActorId(gameId);
      }
    }
    if (patch.gmUserId !== undefined) {
      gmUserId = patch.gmUserId;
    }
    if (patch.actorUserId !== undefined) {
      actorUserId = patch.actorUserId;
      if (actorUserId && gameId) {
        sessionStorage.setItem(`dnd_actor_${gameId}`, actorUserId);
      }
    }
    if (patch.mode !== undefined) {
      selectedMode = patch.mode;
    } else if (gameId) {
      selectedMode = isGameMaster() ? "gm" : "player";
    }
    syncTopSectionsUI({ specs: latestSpecs });
  }

  function clearSessionIdentity(options?: { statusMessage?: string; syncUrl?: boolean }): void {
    gameId = "";
    gmUserId = "";
    actorUserId = "";
    latestSpecs = [];
    lastRosterSourceKey = "";
    hasExplicitRosterState = false;
    removedCombatantIds.clear();
    claimSectionRevealed = Boolean(getUrlSessionCode());
    claimedPCs = [];
    activeNPCs = [];
    resetSessionState();
    syncRosterWithSource([]);
    if (options?.syncUrl !== false) {
      setUrlGameParam(null);
      claimSectionRevealed = false;
    }
    if (topSessionMessage && options?.statusMessage !== undefined) {
      topSessionMessage.textContent = options.statusMessage;
    }
    syncTopSectionsUI({ specs: [] });
  }

  function setSessionMessage(message: string): void {
    if (topSessionMessage) {
      topSessionMessage.textContent = message;
    }
  }

  function notifySessionState(payload: Record<string, unknown>): void {
    const activeActorId = resolveEffectiveActorId(gameId);
    const roleName = getCurrentRoleName();
    applySessionState({
      ...payload,
      role: roleName.toLowerCase(),
      roleName,
      mode: selectedMode,
      gameId,
      actorUserId: activeActorId,
      specs: latestSpecs,
      // Honor an explicit roster payload when provided (e.g. a state_sync
      // from another client). Falling back to the local arrays keeps the
      // local-edit call sites unchanged.
      claimed_pcs:
        (payload.claimed_pcs as RosterCharacterSelection[] | undefined) ?? claimedPCs,
      active_npcs:
        (payload.active_npcs as RosterCharacterSelection[] | undefined) ?? activeNPCs,
    });
  }

  function bindEvents(): void {
    if (sessionInitialized) return;
    sessionInitialized = true;

    scenarioSelect?.addEventListener("change", () => {
      lastRosterSourceKey = "";
      hasExplicitRosterState = false;
      removedCombatantIds.clear();
      claimedPCs = [];
      activeNPCs = [];
      syncRosterWithSource(latestSpecs);
      renderClaimCharactersPanel();
      dispatchRosterUpdated();
    });

    createGameBtn?.addEventListener("click", () => {
      lastRosterSourceKey = "";
      hasExplicitRosterState = false;
      removedCombatantIds.clear();
      claimedPCs = [];
      activeNPCs = [];
      revealClaimSection();
      dispatchRosterUpdated();
    });

    joinModeBtn?.addEventListener("click", () => {
      lastRosterSourceKey = "";
      revealClaimSection();
      dispatchRosterUpdated();
    });

    modeGmRadio?.addEventListener("change", () => {
      if (modeGmRadio.checked) {
        setMode("gm", { focusInput: false });
      }
    });

    modePlayerRadio?.addEventListener("change", () => {
      if (modePlayerRadio.checked) {
        setMode("player", { focusInput: true });
      }
    });

    topGameIdInput?.addEventListener("input", () => {
      const caret = topGameIdInput.selectionStart;
      const upper = normalizeGameCode(topGameIdInput.value);
      if (topGameIdInput.value !== upper) {
        topGameIdInput.value = upper;
        if (caret !== null) {
          topGameIdInput.setSelectionRange(caret, caret);
        }
      }
    });

    topGameIdInput?.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && selectedMode === "player") {
        event.preventDefault();
        joinModeBtn?.click();
      }
    });

    tabPc?.addEventListener("click", () => setActiveTab("pc"));
    tabNpc?.addEventListener("click", () => setActiveTab("npc"));
    tabPc?.addEventListener("keydown", handleTabKeydown);
    tabNpc?.addEventListener("keydown", handleTabKeydown);

    pcAddBtn?.addEventListener("click", () => {
      if (!pcSelect || !pcSelect.value) return;
      const chosen = availablePCs.find((item) => item.id === pcSelect.value);
      if (!chosen) return;

      const activeGameId = normalizeGameCode(gameId || topGameIdInput?.value || "");
      let effectiveActorId = resolveEffectiveActorId(activeGameId);
      if (!effectiveActorId && activeGameId) {
        effectiveActorId = `player_${
          crypto.randomUUID?.().slice(0, 8) ?? Math.random().toString(36).slice(2, 10)
        }`;
        actorUserId = effectiveActorId;
        sessionStorage.setItem(`dnd_actor_${activeGameId}`, effectiveActorId);
      }

      removedCombatantIds.delete(chosen.id);
      const ownerTag = effectiveActorId || (isGameMaster() ? "Host" : "Player");

      if (!claimedPCs.some((item) => item.id === chosen.id)) {
        claimedPCs.push({
          id: chosen.id,
          name: chosen.name,
          claimedBy: ownerTag,
        });
        hasExplicitRosterState = true;
      }

      if (latestSpecs.length > 0 && effectiveActorId) {
        latestSpecs = latestSpecs.map((spec) =>
          spec.id === chosen.id && !spec.owner_user_id
            ? { ...spec, owner_user_id: effectiveActorId }
            : spec
        );
      }

      pcSelect.value = "";
      renderClaimCharactersPanel();
      syncTopSectionsUI({ specs: latestSpecs });
      dispatchRosterUpdated(activeGameId);
      emitRosterBroadcast(activeGameId);
      notifySessionState({
        specs: latestSpecs,
        claimed_pcs: claimedPCs,
        active_npcs: activeNPCs,
      });
      emitInitiativeRoll({ id: chosen.id, name: chosen.name, claimedBy: ownerTag });
      void persistRosterToBackend();
    });

    npcAddBtn?.addEventListener("click", () => {
      if (!isGameMaster() || !npcSelect || !npcSelect.value) return;
      const chosen = availableNPCs.find((item) => item.id === npcSelect.value);
      if (!chosen) return;

      removedCombatantIds.delete(chosen.id);
      if (!activeNPCs.some((item) => item.id === chosen.id)) {
        activeNPCs.push({ id: chosen.id, name: chosen.name });
        hasExplicitRosterState = true;
      }
      npcSelect.value = "";
      renderClaimCharactersPanel();
      syncTopSectionsUI({ specs: latestSpecs });
      dispatchRosterUpdated();
      emitRosterBroadcast();
      notifySessionState({
        specs: latestSpecs,
        claimed_pcs: claimedPCs,
        active_npcs: activeNPCs,
      });
      emitInitiativeRoll({ id: chosen.id, name: chosen.name });
      void persistRosterToBackend();
    });

    // Subscribe to the central session store instead of the legacy
    // `rpg:session-state` window event: every normalized snapshot update now
    // flows through one dispatcher (see sessionStore.ts).
    subscribeSessionState((snapshot) => {
      const incomingPcs = snapshot.claimed_pcs;
      const incomingNpcs = snapshot.active_npcs;

      if (Array.isArray(incomingPcs)) {
        const sanitizedPcs = sanitizeEntries(incomingPcs, { ignoreRemovedIds: true });
        for (const pc of sanitizedPcs) {
          removedCombatantIds.delete(pc.id);
        }
        claimedPCs = sanitizedPcs;
        hasExplicitRosterState = true;
      }

      if (Array.isArray(incomingNpcs)) {
        const sanitizedNpcs = sanitizeEntries(incomingNpcs, { ignoreRemovedIds: true });
        for (const npc of sanitizedNpcs) {
          removedCombatantIds.delete(npc.id);
        }
        activeNPCs = sanitizedNpcs;
        hasExplicitRosterState = true;
      }

      if (Array.isArray(snapshot.specs) && snapshot.specs.length > 0) {
        const claimedIdToOwner = new Map(
          claimedPCs.map((pc) => [pc.id, pc.claimedBy ?? null])
        );
        const activeNpcIdSet = new Set(activeNPCs.map((npc) => npc.id));

        latestSpecs = snapshot.specs.map((spec) => {
          if (removedCombatantIds.has(spec.id)) {
            return { ...spec, owner_user_id: null };
          }
          if (claimedIdToOwner.has(spec.id)) {
            return {
              ...spec,
              role: "player",
              owner_user_id: claimedIdToOwner.get(spec.id) ?? null,
            };
          }
          if (activeNpcIdSet.has(spec.id)) {
            return {
              ...spec,
              role: isNpcOrMonsterRole(spec.role) ? spec.role : "monster",
            };
          }
          if (isNpcOrMonsterRole(spec.role)) {
            if (hasExplicitRosterState && !activeNpcIdSet.has(spec.id)) {
              return { ...spec, owner_user_id: null };
            }
            return spec;
          }
          if (hasExplicitRosterState) {
            return {
              ...spec,
              owner_user_id: claimedIdToOwner.get(spec.id) ?? null,
            };
          }
          return spec;
        });
      } else if (latestSpecs.length > 0 && hasExplicitRosterState) {
        const claimedIdToOwner = new Map(
          claimedPCs.map((pc) => [pc.id, pc.claimedBy ?? null])
        );
        const activeNpcIdSet = new Set(activeNPCs.map((npc) => npc.id));
        latestSpecs = latestSpecs.map((spec) => {
          if (removedCombatantIds.has(spec.id)) {
            return { ...spec, owner_user_id: null };
          }
          if (claimedIdToOwner.has(spec.id)) {
            return {
              ...spec,
              role: "player",
              owner_user_id: claimedIdToOwner.get(spec.id) ?? null,
            };
          }
          if (activeNpcIdSet.has(spec.id)) {
            return {
              ...spec,
              role: isNpcOrMonsterRole(spec.role) ? spec.role : "monster",
            };
          }
          if (isNpcOrMonsterRole(spec.role)) {
            return !activeNpcIdSet.has(spec.id) ? { ...spec, owner_user_id: null } : spec;
          }
          return {
            ...spec,
            owner_user_id: claimedIdToOwner.get(spec.id) ?? null,
          };
        });
      }

      lastRosterSourceKey = "";
      syncRosterWithSource(latestSpecs);
      renderClaimCharactersPanel();
      syncTopSectionsUI({ specs: latestSpecs });
    });

    window.addEventListener("popstate", () => {
      const code = getUrlSessionCode();
      if (code) {
        claimSectionRevealed = true;
        setSessionIdentity({ gameId: code, revealClaimSection: true });
      } else {
        clearSessionIdentity({ syncUrl: false });
      }
    });
  }

  bindEvents();
  setActiveTab(activeTab);

  const initialCode = getUrlSessionCode();
  if (initialCode) {
    gameId = initialCode;
    selectedMode = "player";
    claimSectionRevealed = true;
    resolveEffectiveActorId(initialCode);
    if (topGameIdInput) {
      topGameIdInput.value = initialCode;
    }
  }

  syncTopSectionsUI();

  return {
    getSnapshot: () => ({
      mode: selectedMode,
      gameId,
      gmUserId,
      actorUserId: resolveEffectiveActorId(gameId),
      roleName: getCurrentRoleName(),
      isGameMaster: isGameMaster(),
      hasSession: Boolean(gameId),
      claimSectionRevealed: claimSectionRevealed || Boolean(getUrlSessionCode()),
      specs: latestSpecs,
      claimed_pcs: claimedPCs.filter((pc) => !removedCombatantIds.has(pc.id)),
      active_npcs: activeNPCs.filter((npc) => !removedCombatantIds.has(npc.id)),
      encounterId: getSessionState().encounter_id,
      encounterName: getSessionState().encounter_name,
    }),
    getMode: () => selectedMode,
    setMode,
    getGameId: () => gameId,
    getGmUserId: () => gmUserId,
    getActorUserId: () => resolveEffectiveActorId(gameId),
    setSessionIdentity,
    clearSessionIdentity,
    setSessionMessage,
    revealClaimSection,
    getUrlSessionCode,
    isGameMaster,
    getCurrentRoleName,
    getClaimedCharacterNames,
    getSelectedPcIds,
    getSelectedNpcIds,
    isCombatantSelected,
    removeCharacterFromRoster,
    getSelectedScenario,
    inferEncounterTitle,
    syncTopSectionsUI,
    notifySessionState,
  };
}

export function getGameSessionController(): GameSessionController {
  if (!sharedController) {
    sharedController = createGameSessionController();
  }
  return sharedController;
}

export function initGameSession(): GameSessionController {
  const controller = getGameSessionController();
  if (sessionInitialized) {
    return controller;
  }
  sessionInitialized = true;
  if (controller.getUrlSessionCode()) {
    controller.revealClaimSection();
  }
  controller.syncTopSectionsUI({ specs: controller.getSelectedScenario().combatants });
  return controller;
}

export function initGameApp(): GameSessionController {
  const controller = initGameSession();
  if (!appInitialized) {
    appInitialized = true;
    initCombatSession(controller);
  }
  return controller;
}
