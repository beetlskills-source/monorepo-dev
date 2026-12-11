import {
  createCharacterDetailModal,
  createInitiativeRollModal,
  type InitiativeRollResult,
} from "./combatantModal";
import {
  createAiChurnFloater,
  createTurnAnimationController,
  getActionVisualCue,
  pickOldSageLine,
  resolveOverallOutcome,
} from "./combatTurnEffects";
import {
  initGameSession,
  normalizeGameCode,
  type GameSessionController,
} from "./gameSession";
import { rollDie } from "./dice";
import { getSessionState } from "./sessionStore";
import type {
  CombatantAction,
  CombatantSpec,
  CombatantState,
  CreateGameResponse,
  GetGameResponse,
  ResolveTurnResponse,
  StoredGameState,
} from "./apis/turn";

interface WsStateSyncMessage {
  type?: string;
  game_id?: string;
  state?: StoredGameState;
  claimed_pcs?: unknown;
  active_npcs?: unknown;
  combatants?: CombatantSpec[];
  narrative?: string;
  narrative_entries?: string[];
  // "run_narration" relay fields (broadcast to every party client when a turn
  // is resolved so the "Old sage" textbox animates everywhere, not just locally).
  narration_id?: string;
  icon?: string;
  badge_text?: string;
  style_class?: string;
  sub_text?: string;
}

interface RunNarrationPayload {
  narration_id: string;
  icon: string;
  badge_text: string;
  style_class: string;
  sub_text: string;
}

let initialized = false;

export function initCombatSession(
  sessionController: GameSessionController = initGameSession()
): void {
  if (initialized) return;
  initialized = true;

  const createGameBtn = document.getElementById("create-game-btn") as HTMLButtonElement;
  const joinModeBtn = document.getElementById("join-mode-btn") as HTMLButtonElement;
  const topGameIdInput = document.getElementById("top-game-id-input") as HTMLInputElement;
  const statusBar = document.getElementById("status-bar")!;
  const workspaceGrid = document.getElementById("workspace-grid")!;
  const takeTurnCard = document.getElementById("take-turn-card")!;
  const turnStateBadge = document.getElementById("turn-state-badge")!;
  const actionSelect = document.getElementById("action-select") as HTMLSelectElement;
  const targetSelect = document.getElementById("target-select") as HTMLSelectElement;
  const turnCueTitle = document.getElementById("turn-cue-title")!;
  const turnCueInput = document.getElementById("turn-cue-input") as HTMLInputElement;
  const turnEffectBox = document.getElementById("turn-effect-box")!;
  const eventsLog = document.getElementById("events-log")!;
  const resolveBtn = document.getElementById("resolve-btn") as HTMLButtonElement;
  const narrativeBox = document.getElementById("narrative-box")!;
  const storySyncCaption = document.getElementById("story-sync-caption")!;

  const spriteController = createTurnAnimationController();
  const aiFloater = createAiChurnFloater();
  // Character info modal (opens on any roster/pill sprite click) and the
  // animated initiative roll modal shown when a character joins the roster.
  const characterModal = createCharacterDetailModal();
  const initiativeModal = createInitiativeRollModal();

  let roundNumber = 1;
  let maxRounds = 10;
  let turnIndex = 0;
  let initiativeRolled = true;
  let turnOrderIds: string[] = [];
  let specs: CombatantSpec[] = [];
  let states: CombatantState[] = [];
  let narrativeEntries: string[] = [];
  let isNarrating = false;
  let isBusyRequest = false;

  let socket: WebSocket | null = null;
  let socketGameId = "";
  let socketUrlOverride = "";
  let pendingRosterPayload: string | null = null;
  let pendingFollowUpSyncGameId: string | null = null;
  // Latest state_sync frame received while the client was busy/narrating.
  // Kept so roster changes are not lost; flushed as soon as we are idle again.
  let pendingStateSync: {
    id: string;
    state: StoredGameState;
    entries?: string[];
    narrative?: string;
  } | null = null;
  // De-dupe key for the broadcast "Old sage" textbox so a retransmitted or
  // re-rendered run_narration frame never restarts an in-flight animation.
  let lastNarrationId = "";
  let narratingHideTimer: number | undefined;

  // Show the animated textbox for a resolved turn, then auto-hide it. Shared by
  // the acting client (local trigger) and every other party client (relayed
  // run_narration frame) so they behave identically.
  function applyNarrationFloater(payload: {
    icon: string;
    badgeText: string;
    styleClass: string;
    subText: string;
  }) {
    aiFloater.showFromCue(payload);
    if (narratingHideTimer !== undefined) {
      window.clearTimeout(narratingHideTimer);
    }
    narratingHideTimer = window.setTimeout(() => {
      narratingHideTimer = undefined;
      void aiFloater.hideAfterMinDuration(3000);
    }, 0);
  }

  function buildRunNarrationPayload(params: {
    narrationId: string;
    events: string[];
    status: string;
    actorName?: string;
    targetName?: string;
    selectedAction?: CombatantAction;
    states: CombatantState[];
    overallOutcome: ReturnType<typeof resolveOverallOutcome>;
  }): RunNarrationPayload {
    const cue = getActionVisualCue(
      params.selectedAction,
      params.events,
      params.actorName,
      params.targetName,
      params.overallOutcome,
      params.states
    );
    return {
      narration_id: params.narrationId,
      icon: cue.icon,
      badge_text: cue.badgeText,
      style_class: cue.styleClass,
      sub_text: pickOldSageLine(params.overallOutcome),
    };
  }

  // Relay a run_narration frame to every connected party client. The socket is
  // the existing multiplayer sync layer; if it is not open the floater still
  // shows locally, matching the previous single-client behaviour.
  function broadcastRunNarration(payload: RunNarrationPayload) {
    const targetGameId = normalizeGameCode(sessionController.getGameId());
    if (!targetGameId) return;
    if (socket && socket.readyState === WebSocket.OPEN) {
      try {
        socket.send(
          JSON.stringify({ type: "run_narration", game_id: targetGameId, ...payload })
        );
      } catch {
        // Best-effort transient broadcast; ignore send failures.
      }
    }
  }

  function rollD20(): number {
    return rollDie(20);
  }

  // Any non-player combatant role. Scenarios use "monster", but NPC/enemy
  // variants must be treated identically so enemy targeting/detection is robust.
  function isEnemyRole(role: string | undefined): boolean {
    const normalized = (role ?? "player").trim().toLowerCase();
    return normalized === "monster" || normalized === "npc" || normalized === "enemy";
  }

  function isEnemyCombatant(combatant: {
    id: string;
    role?: string;
  }): boolean {
    const snapshot = getSessionState();
    if (snapshot.claimed_pcs.some((pc) => pc.id === combatant.id)) return false;
    if (snapshot.active_npcs.some((npc) => npc.id === combatant.id)) return true;
    return isEnemyRole(combatant.role);
  }

  function abilityModifier(score: number | undefined): number {
    const safeScore = typeof score === "number" && !Number.isNaN(score) ? score : 10;
    return Math.floor((safeScore - 10) / 2);
  }

  function rollInitiativeForCombatants(combatantList: CombatantSpec[]): {
    rolledSpecs: CombatantSpec[];
    orderedIds: string[];
    rollSummary: string[];
  } {
    const rollSummary: string[] = [];
    const rolledSpecs = combatantList.map((c) => {
      const d20 = rollD20();
      const dexMod = abilityModifier(c.ability_scores?.DEX);
      const totalInit = d20 + dexMod;
      const modText = dexMod >= 0 ? `+${dexMod}` : `${dexMod}`;
      rollSummary.push(`${c.name}: d20(${d20}) ${modText} DEX = ${totalInit}`);
      return {
        ...c,
        initiative: totalInit,
      };
    });

    const orderedIds = [...rolledSpecs]
      .sort((a, b) => (b.initiative ?? 0) - (a.initiative ?? 0))
      .map((c) => c.id);

    return { rolledSpecs, orderedIds, rollSummary };
  }

  function buildWebSocketUrl(targetGameId: string, explicitWsUrl?: string): string | undefined {
    const normalized = normalizeGameCode(targetGameId);
    if (explicitWsUrl && explicitWsUrl.trim()) {
      try {
        const parsed = new URL(explicitWsUrl.trim());
        if (!parsed.searchParams.get("game_id")) {
          parsed.searchParams.set("game_id", normalized);
        }
        return parsed.toString();
      } catch {
        return explicitWsUrl.trim();
      }
    }
    if (socketUrlOverride) {
      return socketUrlOverride;
    }
    // The Astro app exposes no /ws route; without a server-provided ws_url or a
    // prior override there is no reachable socket origin.
    return undefined;
  }

  function closeSessionSocket() {
    socketGameId = "";
    socketUrlOverride = "";
    pendingRosterPayload = null;
    pendingFollowUpSyncGameId = null;
    pendingStateSync = null;
    if (socket) {
      const current = socket;
      socket = null;
      current.onopen = null;
      current.onmessage = null;
      current.onclose = null;
      current.onerror = null;
      try {
        current.close();
      } catch {
        // Ignore close errors during teardown
      }
    }
  }

  function sendSyncFrame(targetGameId: string) {
    const normalized = normalizeGameCode(targetGameId);
    if (!normalized) return;
    if (socket && socket.readyState === WebSocket.OPEN) {
      try {
        socket.send(JSON.stringify({ type: "sync", game_id: normalized }));
        pendingFollowUpSyncGameId = null;
      } catch {
        pendingFollowUpSyncGameId = normalized;
      }
    } else {
      pendingFollowUpSyncGameId = normalized;
    }
  }

  function flushPendingStateSync() {
    if (isBusyRequest || isNarrating) return;
    const pending = pendingStateSync;
    if (!pending) return;
    pendingStateSync = null;
    applyStoredState(pending.id, pending.state, {
      fallbackEntries: pending.entries,
      fallbackNarrative: pending.narrative,
      wsUrl: socketUrlOverride || undefined,
    });
  }

  function connectSessionSocket(targetGameId: string, explicitWsUrl?: string) {
    const normalized = normalizeGameCode(targetGameId);
    if (!normalized) {
      closeSessionSocket();
      return;
    }

    const resolvedUrl = buildWebSocketUrl(normalized, explicitWsUrl);
    if (!resolvedUrl) {
      closeSessionSocket();
      return;
    }
    if (explicitWsUrl && explicitWsUrl.trim()) {
      socketUrlOverride = resolvedUrl;
    }

    if (
      socket &&
      socketGameId === normalized &&
      (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    closeSessionSocket();
    socketGameId = normalized;
    socketUrlOverride = resolvedUrl;

    const ws = new WebSocket(resolvedUrl);
    socket = ws;

    ws.onopen = () => {
      const currentGameId = normalizeGameCode(sessionController.getGameId()) || normalized;
      if (socket !== ws || currentGameId !== normalized) return;
      storySyncCaption.textContent = "Shared table narration (live WebSocket connected)";
      try {
        ws.send(JSON.stringify({ type: "sync", game_id: normalized }));
        if (pendingRosterPayload) {
          ws.send(pendingRosterPayload);
          pendingRosterPayload = null;
        }
        if (pendingFollowUpSyncGameId === normalized) {
          ws.send(JSON.stringify({ type: "sync", game_id: normalized }));
          pendingFollowUpSyncGameId = null;
        }
      } catch {
        // Ignore initial sync send failure
      }
    };

    ws.onmessage = (event) => {
      const currentGameId = normalizeGameCode(sessionController.getGameId()) || normalized;
      if (socket !== ws || !currentGameId || currentGameId !== normalized) return;
      if (typeof event.data !== "string") return;

      let msg: WsStateSyncMessage;
      try {
        msg = JSON.parse(event.data) as WsStateSyncMessage;
      } catch {
        return;
      }

      const msgGameId = normalizeGameCode(msg.game_id || normalized);
      if (msgGameId !== currentGameId) return;

      if (msg.type === "run_narration") {
        // A resolved turn was broadcast by another party client. De-dupe on the
        // narration id so a retransmitted frame (or our own echo) never restarts
        // an in-flight animation.
        const narrationId =
          typeof msg.narration_id === "string" ? msg.narration_id : "";
        if (!narrationId || narrationId === lastNarrationId) return;
        lastNarrationId = narrationId;
        applyNarrationFloater({
          icon: msg.icon ?? "",
          badgeText: msg.badge_text ?? "",
          styleClass: msg.style_class ?? "",
          subText: msg.sub_text ?? "",
        });
        return;
      }

      if (msg.type === "state_sync" && msg.state) {
        // A state_sync frame can arrive while this client is mid-request or
        // narrating. Dropping it would lose roster/state changes made elsewhere,
        // so stash the latest frame and flush it once we are idle again.
        if (isBusyRequest || isNarrating) {
          pendingStateSync = {
            id: currentGameId,
            state: msg.state,
            entries: msg.narrative_entries,
            narrative: msg.narrative,
          };
          return;
        }
        applyStoredState(currentGameId, msg.state, {
          fallbackEntries: msg.narrative_entries,
          fallbackNarrative: msg.narrative,
          wsUrl: socketUrlOverride,
        });
        return;
      }

      if (msg.type === "roster_update") {
        if (msg.state) {
          if (isBusyRequest || isNarrating) {
            pendingStateSync = {
              id: currentGameId,
              state: msg.state,
              entries: msg.narrative_entries,
              narrative: msg.narrative,
            };
            return;
          }
          applyStoredState(currentGameId, msg.state, {
            fallbackEntries: msg.narrative_entries,
            fallbackNarrative: msg.narrative,
            wsUrl: socketUrlOverride,
          });
          return;
        }

        if (isBusyRequest || isNarrating) return;

        const incomingCombatants = Array.isArray(msg.combatants)
          ? msg.combatants
          : specs;

        specs = structuredClone(incomingCombatants);
        states = buildStatesFromSpecs(specs);
        sessionController.notifySessionState({
          status: roundNumber > 0 ? "IN_PROGRESS" : "LOBBY",
          specs,
          states,
          claimed_pcs: msg.claimed_pcs,
          active_npcs: msg.active_npcs,
        });
        renderControls(roundNumber > 0 ? "IN_PROGRESS" : "LOBBY");
      }
    };

    ws.onclose = () => {
      if (socket === ws) {
        socket = null;
        if (normalizeGameCode(sessionController.getGameId()) === normalized) {
          storySyncCaption.textContent = "Shared table narration (WebSocket disconnected)";
        }
      }
    };

    ws.onerror = () => {
      if (socket === ws && normalizeGameCode(sessionController.getGameId()) === normalized) {
        storySyncCaption.textContent = "Shared table narration (WebSocket sync issue)";
      }
    };
  }

  function sendOrQueueRosterBroadcast(
    payloadObj: Record<string, unknown>,
    targetGameId: string
  ) {
    const serialized = JSON.stringify(payloadObj);
    connectSessionSocket(targetGameId, socketUrlOverride || undefined);
    if (socket && socket.readyState === WebSocket.OPEN) {
      pendingRosterPayload = null;
      try {
        socket.send(serialized);
      } catch {
        pendingRosterPayload = serialized;
      }
    } else {
      pendingRosterPayload = serialized;
    }

    window.setTimeout(() => {
      const currentGameId = normalizeGameCode(sessionController.getGameId()) || targetGameId;
      if (currentGameId === targetGameId) {
        sendSyncFrame(targetGameId);
      }
    }, 250);
  }

  function scrollNarrativeToBottom() {
    requestAnimationFrame(() => {
      narrativeBox.scrollTop = narrativeBox.scrollHeight;
    });
  }

  function getStitchedNarrative(): string {
    return narrativeEntries.join("\n\n");
  }

  function renderNarrativeBox() {
    const base = getStitchedNarrative() || "The encounter begins...";
    narrativeBox.textContent = isNarrating ? `${base}\n\nNarrating...` : base;
    scrollNarrativeToBottom();
  }

  function extractEntriesFromState(
    state: StoredGameState | undefined,
    fallbackEntries?: string[],
    fallbackText?: string
  ): string[] {
    const merged: string[] = [];
    const addChunk = (raw: string) => {
      const clean = raw.trim();
      if (clean && (merged.length === 0 || merged[merged.length - 1] !== clean)) {
        merged.push(clean);
      }
    };

    const sourceList =
      Array.isArray(state?.narrative_entries) && state.narrative_entries.length > 0
        ? state.narrative_entries
        : Array.isArray(fallbackEntries) && fallbackEntries.length > 0
          ? fallbackEntries
          : null;

    if (sourceList) {
      for (const item of sourceList) {
        if (typeof item === "string") addChunk(item);
      }
      return merged;
    }

    const rawText =
      (typeof state?.narrative === "string" && state.narrative.trim()) ||
      (typeof fallbackText === "string" && fallbackText.trim()) ||
      "";
    if (rawText) {
      for (const part of rawText.split("\n\n")) {
        addChunk(part);
      }
    }
    return merged;
  }

  function buildStatesFromSpecs(currentSpecs: CombatantSpec[]): CombatantState[] {
    return currentSpecs.map((c) => ({
      id: c.id,
      name: c.name,
      role: c.role ?? "player",
      owner_user_id: c.owner_user_id ?? null,
      controllers: c.controllers ?? [],
      allow_takeover: Boolean(c.allow_takeover || c.co_control),
      current_hp: c.current_hp ?? c.max_hp,
      max_hp: c.max_hp,
      armor_class: c.base_ac,
      initiative: c.initiative ?? 0,
      is_alive: (c.current_hp ?? c.max_hp) > 0,
      conditions: (c.conditions ?? []).map((cond) => cond.type),
    }));
  }

  function syncSpecsWithStates() {
    const byId = new Map(states.map((s) => [s.id, s]));
    specs = specs.map((spec) => {
      const st = byId.get(spec.id);
      if (!st) return spec;
      return {
        ...spec,
        owner_user_id: st.owner_user_id ?? spec.owner_user_id ?? null,
        controllers: st.controllers ?? spec.controllers ?? [],
        allow_takeover: Boolean(
          st.allow_takeover || spec.allow_takeover || spec.co_control
        ),
        current_hp: st.current_hp,
        initiative: st.initiative,
        conditions: st.conditions.map((name) => ({
          type: name as "Poisoned" | "Dodging" | "Burning",
        })),
      };
    });
  }

  function getActiveStates(): CombatantState[] {
    return states.filter((c) => sessionController.isCombatantSelected(c));
  }

  function getOrderedStates(): CombatantState[] {
    const active = getActiveStates();
    const byId = new Map(active.map((s) => [s.id, s]));
    const ordered: CombatantState[] = [];
    const seen = new Set<string>();

    for (const id of turnOrderIds) {
      const st = byId.get(id);
      if (st && !seen.has(id)) {
        ordered.push(st);
        seen.add(id);
      }
    }

    const remaining = [...active]
      .filter((s) => !seen.has(s.id))
      .sort((a, b) => b.initiative - a.initiative);

    return [...ordered, ...remaining];
  }

  function getNextCombatant(status: string): CombatantState | undefined {
    if (status !== "IN_PROGRESS") return undefined;
    const ordered = getOrderedStates();
    if (ordered.length === 0) return undefined;
    for (let offset = 0; offset < ordered.length; offset += 1) {
      const candidate = ordered[(turnIndex + offset) % ordered.length];
      if (candidate.is_alive) return candidate;
    }
    return undefined;
  }

  function resolveTargetNameForTurn(
    actorName: string | undefined,
    chosenTargetIdx: number,
    outcomeEvents: string[]
  ): string | undefined {
    const active = getActiveStates();
    const actor = active.find((s) => s.name === actorName);
    const actorIsEnemy = actor ? isEnemyCombatant(actor) : false;
    const validTargets = actorIsEnemy
      ? active.filter((c) => !isEnemyCombatant(c) && c.is_alive)
      : active.filter((c) => isEnemyCombatant(c) && c.is_alive);

    const selectedTarget = validTargets[chosenTargetIdx]?.name;
    if (selectedTarget) return selectedTarget;

    const lowerEvents = outcomeEvents.join(" ").toLowerCase();
    const mentioned = active.find(
      (c) =>
        c.name.toLowerCase() !== (actorName ?? "").toLowerCase() &&
        lowerEvents.includes(c.name.toLowerCase())
    );
    return mentioned?.name;
  }

  function updateTurnEffect(newEvents: string[]) {
    if (!newEvents || newEvents.length === 0) {
      turnEffectBox.textContent = "No events recorded for this turn.";
      return;
    }
    turnEffectBox.textContent = newEvents.join("\n");
  }

  function getCombatantOwnership(c: CombatantState): {
    ownerId: string | null;
    controllers: Set<string>;
    spec?: CombatantSpec;
  } {
    const spec = specs.find((item) => item.id === c.id);
    const claimed = getSessionState().claimed_pcs.find((item) => item.id === c.id);
    const ownerId = claimed?.claimedBy || c.owner_user_id || spec?.owner_user_id || null;
    const controllers = new Set<string>([...(c.controllers ?? []), ...(spec?.controllers ?? [])]);
    return { ownerId: ownerId ? String(ownerId) : null, controllers, spec };
  }

  // Strict local ownership: the local actor owns or is an explicit controller of
  // this combatant. Monster / NPC turns belong to the Game Master. Unlike
  // `canControlCharacter`, this deliberately EXCLUDES the GM "may take over"
  // branch, so a GM who is only permitted to take over a player-owned PC does
  // not have the banner read "Your Turn Now" on their own screen.
  function ownsOrControlsCombatant(c: CombatantState): boolean {
    if (isEnemyCombatant(c)) return sessionController.isGameMaster();
    const actorUserId = sessionController.getActorUserId();
    if (!actorUserId) return false;
    const { ownerId, controllers } = getCombatantOwnership(c);
    return ownerId === actorUserId || controllers.has(actorUserId);
  }

  function canControlCharacter(c: CombatantState): boolean {
    const actorUserId = sessionController.getActorUserId();
    const snapshot = getSessionState();
    const actorMember = actorUserId ? snapshot.members[actorUserId] : undefined;
    if (!actorUserId || !actorMember) return false;

    if (ownsOrControlsCombatant(c)) return true;

    const { ownerId, spec } = getCombatantOwnership(c);
    if (
      sessionController.isGameMaster() &&
      (!ownerId || c.allow_takeover || spec?.allow_takeover || spec?.co_control)
    ) {
      return true;
    }
    return false;
  }

  function canActOnNextCombatant(nextCombatant: CombatantState | undefined): boolean {
    if (!nextCombatant) return false;
    if (isEnemyCombatant(nextCombatant)) {
      return sessionController.isGameMaster();
    }
    return canControlCharacter(nextCombatant);
  }

  function memberLabel(userId: string | null | undefined): string {
    const clean = (userId ?? "").trim();
    if (!clean) return "another player";
    const member = getSessionState().members[clean];
    if (member && member.display_name) return member.display_name;
    return clean;
  }

  function syncTurnOwnershipVisual(
    status: string,
    nextCombatant: CombatantState | undefined,
    allowedToAct: boolean,
    hasValidTargets: boolean
  ) {
    const { gameId } = sessionController.getSnapshot();
    // "My turn" requires BOTH permission to act (allowedToAct, which keeps GM
    // takeover execution working) AND actual local ownership of the active
    // combatant. This stops the GM's screen from claiming a player-owned PC's
    // turn as its own.
    const ownsActive = nextCombatant ? ownsOrControlsCombatant(nextCombatant) : false;
    const isMyTurn = Boolean(
      gameId &&
        status === "IN_PROGRESS" &&
        nextCombatant &&
        ownsActive &&
        allowedToAct &&
        hasValidTargets
    );
    takeTurnCard.classList.toggle("turn-card-active", isMyTurn);
    takeTurnCard.classList.toggle("turn-card-waiting", !isMyTurn);

    turnStateBadge.classList.toggle("turn-state-green", isMyTurn);
    turnStateBadge.classList.toggle("turn-state-red", !isMyTurn);

    if (!gameId) {
      turnStateBadge.innerHTML =
        "<strong>Lobby:</strong> Select <strong>Game Master</strong> to create a game, or <strong>Player</strong> to join with a Game ID.";
      return;
    }

    if (status !== "IN_PROGRESS") {
      turnStateBadge.innerHTML = `<strong>Encounter Ended:</strong> Status is ${status}.`;
      return;
    }

    if (!nextCombatant) {
      turnStateBadge.innerHTML =
        "<strong>Not Your Turn:</strong> No active combatant available.";
      return;
    }

    if (!hasValidTargets) {
      turnStateBadge.innerHTML =
        "<strong>Waiting for Enemy / NPC:</strong> The Host must select at least one Non-Player Character before a turn can run.";
      return;
    }

    const isMonster = isEnemyCombatant(nextCombatant);
    const kindLabel = isMonster ? "Monster" : "Player Character";
    const { ownerId: activeOwnerId } = getCombatantOwnership(nextCombatant);
    let badge = "Your turn";
    let badgeMod = "turn-control-you";
    if (!ownsActive) {
      // The local client can only watch (or, for the GM, take over) this turn.
      if (isMonster) {
        badge = "Host Control";
        badgeMod = "turn-control-host";
      } else {
        badge = `Held by ${memberLabel(activeOwnerId ?? nextCombatant.owner_user_id)}`;
        badgeMod = "turn-control-other";
      }
    }
    const init =
      typeof nextCombatant.initiative === "number" ? nextCombatant.initiative : 0;
    const heading = isMyTurn ? "Your Turn Now" : "Active Turn";

    turnStateBadge.innerHTML = "";
    const inner = document.createElement("div");
    inner.className = "turn-banner-inner";
    const turnSprite = spriteController.createSpriteAvatar(
      nextCombatant.name,
      nextCombatant.role,
      "lg",
      nextCombatant.id
    );
    turnSprite.classList.add("combatant-sprite-clickable");
    turnSprite.tabIndex = 0;
    turnSprite.setAttribute("role", "button");
    turnSprite.title = `View details for ${nextCombatant.name}`;
    inner.appendChild(turnSprite);

    const text = document.createElement("div");
    text.className = "turn-banner-text";

    const head = document.createElement("div");
    head.className = "turn-banner-head";
    const headStrong = document.createElement("strong");
    headStrong.textContent = `${heading}: ${nextCombatant.name}`;
    const badgeEl = document.createElement("span");
    badgeEl.className = `turn-control-badge ${badgeMod}`;
    badgeEl.textContent = badge;
    head.appendChild(headStrong);
    head.appendChild(badgeEl);

    const meta = document.createElement("div");
    meta.className = "turn-banner-meta";
    meta.textContent = `${kindLabel} • Init ${init}`;

    text.appendChild(head);
    text.appendChild(meta);
    inner.appendChild(text);
    turnStateBadge.appendChild(inner);
  }

  function syncCueBox(
    status: string,
    nextCombatant: CombatantState | undefined,
    allowedToAct: boolean
  ) {
    const hasSession = Boolean(sessionController.getGameId());
    const isMonsterTurn = nextCombatant ? isEnemyCombatant(nextCombatant) : false;
    turnCueInput.classList.toggle("cue-monster", isMonsterTurn);
    turnCueInput.classList.toggle("cue-pc", !isMonsterTurn);

    if (!hasSession) {
      turnCueTitle.textContent = "Turn Cue";
      turnCueInput.placeholder = "Create or join a game first...";
      turnCueInput.disabled = true;
      return;
    }

    if (!nextCombatant || status !== "IN_PROGRESS") {
      turnCueTitle.textContent = "Turn Cue";
      turnCueInput.placeholder = "No active turn...";
      turnCueInput.disabled = true;
      return;
    }

    if (isMonsterTurn) {
      turnCueTitle.textContent = `Monster Cue (${nextCombatant.name})`;
      turnCueInput.placeholder = allowedToAct
        ? "Host cue: e.g. Flank the ranged attacker, fight recklessly..."
        : "Host only — monster turn in progress";
    } else {
      turnCueTitle.textContent = `Player Character Cue (${nextCombatant.name})`;
      turnCueInput.placeholder = allowedToAct
        ? "Player cue: e.g. Hold the chokepoint, protect the low-HP ally..."
        : "Not your turn — wait for your character's turn";
    }

    turnCueInput.disabled = !allowedToAct;
  }

  function enterLobbyState(statusMessage?: string) {
    closeSessionSocket();
    aiFloater.hideImmediately();
    spriteController.clearOverallOutcomeEffect(statusBar);
    roundNumber = 1;
    maxRounds = 10;
    turnIndex = 0;
    initiativeRolled = true;
    turnOrderIds = [];
    specs = [];
    states = [];
    narrativeEntries = [];
    isNarrating = false;
    isBusyRequest = false;
    spriteController.resetAnimationKey();

    sessionController.clearSessionIdentity({
      statusMessage,
      syncUrl: true,
    });
    workspaceGrid.classList.add("is-hidden");
    actionSelect.innerHTML = "";
    targetSelect.innerHTML = "";
    turnCueInput.value = "";
    turnEffectBox.textContent = "No turn resolved yet.";
    storySyncCaption.textContent = "Shared table narration (live WebSocket sync)";
    renderNarrativeBox();
    renderControls("LOBBY");
  }

  function renderControls(status = "IN_PROGRESS") {
    const gameId = sessionController.getGameId();
    const hasSession = Boolean(gameId);
    workspaceGrid.classList.toggle("is-hidden", !hasSession);

    sessionController.syncTopSectionsUI({ specs });
    statusBar.textContent = hasSession
      ? `Round ${roundNumber} / ${maxRounds} — Status: ${status}`
      : "Lobby — No Active Session";

    const activeStates = getActiveStates();

    if (hasSession) {
      spriteController.triggerOverallOutcomeEffect({
        gameId,
        status,
        states: activeStates,
        anchorElement: statusBar,
      });
    } else {
      spriteController.clearOverallOutcomeEffect(statusBar);
    }

    const nextCombatant = getNextCombatant(status);
    const isMonsterNext = nextCombatant ? isEnemyCombatant(nextCombatant) : false;
    // Authorization for the active turn. Declared here (not inside an `if`) so
    // the banner, cue box, and Run button all evaluate against the same value.
    const allowedToAct = canActOnNextCombatant(nextCombatant);

    const activeSpec = nextCombatant
      ? specs.find((s) => s.id === nextCombatant.id)
      : undefined;
    const actions = activeSpec?.actions ?? [];
    actionSelect.innerHTML = "";
    actions.forEach((act, idx) => {
      const opt = document.createElement("option");
      opt.value = String(idx);
      opt.textContent = `${act.name} (${act.ability})`;
      actionSelect.appendChild(opt);
    });

    const validTargets = isMonsterNext
      ? activeStates.filter((c) => !isEnemyCombatant(c) && c.is_alive)
      : activeStates.filter((c) => isEnemyCombatant(c) && c.is_alive);

    targetSelect.innerHTML = "";
    validTargets.forEach((t, idx) => {
      const opt = document.createElement("option");
      opt.value = String(idx);
      opt.textContent = `${t.name} (HP ${t.current_hp}/${t.max_hp})`;
      targetSelect.appendChild(opt);
    });

    const hasValidTargets = validTargets.length > 0;
    syncTurnOwnershipVisual(status, nextCombatant, allowedToAct, hasValidTargets);
    syncCueBox(status, nextCombatant, allowedToAct);

    resolveBtn.disabled =
      !hasSession ||
      status !== "IN_PROGRESS" ||
      !nextCombatant ||
      !hasValidTargets ||
      !allowedToAct ||
      isBusyRequest;
    sessionController.notifySessionState({
      status,
      specs,
      states,
      round_number: roundNumber,
      max_rounds: maxRounds,
      turn_index: turnIndex,
      turn_order_ids: turnOrderIds,
    });
  }

  function appendEvents(newEvents: string[]) {
    for (const line of newEvents) {
      const li = document.createElement("li");
      li.textContent = line;
      eventsLog.appendChild(li);
    }
  }

  function applyStoredState(
    id: string,
    state: StoredGameState,
    options?: {
      createdGmId?: string;
      fallbackEntries?: string[];
      fallbackNarrative?: string;
      wsUrl?: string;
    }
  ) {
    const normalizedId = normalizeGameCode(id);
    const isNewSession = sessionController.getGameId() !== normalizedId;

    const nextGmUserId = options?.createdGmId || state.gm_user_id || "";
    let nextActorUserId = "";
    if (options?.createdGmId) {
      nextActorUserId = options.createdGmId;
      sessionStorage.setItem(`dnd_actor_${normalizedId}`, options.createdGmId);
    } else {
      nextActorUserId =
        sessionStorage.getItem(`dnd_actor_${normalizedId}`) ??
        sessionController.getActorUserId() ??
        "";
    }

    const nextMode =
      nextActorUserId && nextGmUserId && nextActorUserId === nextGmUserId ? "gm" : "player";

    roundNumber = state.round_number ?? 1;
    maxRounds = state.max_rounds ?? 10;
    turnIndex = state.turn_index ?? 0;
    initiativeRolled = state.initiative_rolled ?? true;
    turnOrderIds = state.turn_order_ids ?? [];
    specs = structuredClone(state.combatants ?? []);
    states = buildStatesFromSpecs(specs);

    sessionController.setSessionIdentity(
      {
        gameId: normalizedId,
        gmUserId: nextGmUserId,
        actorUserId: nextActorUserId,
        mode: nextMode,
        syncUrl: true,
        revealClaimSection: true,
      },
      specs
    );

    const serverEntries = extractEntriesFromState(
      state,
      options?.fallbackEntries,
      options?.fallbackNarrative
    );
    if (serverEntries.length > 0) {
      narrativeEntries = serverEntries;
    } else if (isNewSession) {
      narrativeEntries = [];
    }

    renderNarrativeBox();
    sessionController.notifySessionState({
      status: state.status || "IN_PROGRESS",
      specs,
      states,
      claimed_pcs: state.claimed_pcs,
      active_npcs: state.active_npcs,
      encounter_id: state.encounter_id ?? undefined,
      encounter_name: state.encounter_name ?? undefined,
      encounter_level: state.encounter_level ?? undefined,
      members: state.members,
      last_action: state.last_action ?? undefined,
      last_turn: state.last_turn ?? undefined,
    });
    renderControls(state.status || "IN_PROGRESS");
    connectSessionSocket(normalizedId, options?.wsUrl);
  }

  async function createNewEncounter() {
    sessionController.revealClaimSection();
    sessionController.setMode("gm", { focusInput: false, clearMessage: false });
    createGameBtn.disabled = true;
    isBusyRequest = true;
    try {
      const selected = sessionController.getSelectedScenario();
      const baseSpecs = structuredClone(selected.combatants);
      const { rolledSpecs, orderedIds, rollSummary } = rollInitiativeForCombatants(baseSpecs);
      const openingLine = selected.description || "The encounter begins...";
      const initLine = `Initiative (1d20 + DEX): ${rollSummary.join(" | ")}`;
      const levelMatch = selected.title.match(/lvl\s*(\d+)/i);
      const initialState: StoredGameState = {
        round_number: 1,
        max_rounds: selected.maxRounds ?? 10,
        turn_index: 0,
        initiative_rolled: true,
        turn_order_ids: orderedIds,
        status: "IN_PROGRESS",
        combatants: rolledSpecs,
        encounter_id: selected.id,
        encounter_name: selected.title,
        encounter_level: levelMatch ? Number(levelMatch[1]) : null,
        narrative_entries: [openingLine],
        narrative: openingLine,
      };

      const res = await fetch("/apis/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create",
          initial_state: initialState,
        }),
      });

      const data = (await res.json()) as CreateGameResponse & {
        error?: string;
        detail?: string;
      };
      if (!res.ok) {
        const msg = data.error ?? data.detail ?? JSON.stringify(data);
        sessionController.setSessionMessage(`Error creating game (${res.status}): ${msg}`);
        return;
      }

      const createdId = normalizeGameCode(data.game_id);
      turnCueInput.value = "";
      eventsLog.innerHTML = "";
      appendEvents([initLine]);
      turnEffectBox.textContent = initLine;
      sessionController.setSessionMessage(
        `Game created! Share Game ID "${createdId}" with other players.`
      );
      applyStoredState(createdId, data.state, {
        createdGmId: data.gm_user_id,
        fallbackEntries: [openingLine],
        fallbackNarrative: openingLine,
        wsUrl: data.ws_url,
      });
    } finally {
      isBusyRequest = false;
      createGameBtn.disabled = false;
      renderControls(sessionController.getGameId() ? "IN_PROGRESS" : "LOBBY");
      flushPendingStateSync();
    }
  }

  async function loadExistingEncounter(existingId: string): Promise<boolean> {
    const normalizedId = normalizeGameCode(existingId);
    if (!normalizedId) return false;

    const savedActor = sessionStorage.getItem(`dnd_actor_${normalizedId}`) ?? "";
    const query = savedActor
      ? `?game_id=${encodeURIComponent(normalizedId)}&user_id=${encodeURIComponent(savedActor)}`
      : `?game_id=${encodeURIComponent(normalizedId)}`;
    const res = await fetch(`/apis/turn${query}`);
    if (!res.ok) return false;

    const data = (await res.json()) as GetGameResponse;
    if (!data.game_id || !data.state) return false;

    applyStoredState(data.game_id, data.state, {
      fallbackEntries: data.narrative_entries,
      fallbackNarrative: data.narrative,
      wsUrl: data.ws_url,
    });

    return true;
  }

  async function ensureSessionMember(targetGameId: string): Promise<string> {
    const normalizedId = normalizeGameCode(targetGameId);
    if (!normalizedId) return "";

    const existingId =
      sessionStorage.getItem(`dnd_actor_${normalizedId}`) ??
      sessionController.getActorUserId() ??
      "";
    if (existingId && !existingId.startsWith("player_")) {
      return existingId;
    }

    try {
      const res = await fetch("/apis/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "join",
          game_id: normalizedId,
          user_id: existingId || undefined,
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          user_id?: string;
          actor_user_id?: string;
          member_id?: string;
        };
        const joinedId =
          (typeof data.user_id === "string" && data.user_id.trim()) ||
          (typeof data.actor_user_id === "string" && data.actor_user_id.trim()) ||
          (typeof data.member_id === "string" && data.member_id.trim()) ||
          "";
        if (joinedId) {
          sessionStorage.setItem(`dnd_actor_${normalizedId}`, joinedId);
          sessionController.setSessionIdentity({ actorUserId: joinedId }, specs);
          return joinedId;
        }
      }
    } catch {
      // Ignore network error during join registration
    }
    return existingId;
  }

  function triggerEventSync() {
    const activeGameId = sessionController.getGameId();
    if (!activeGameId || isBusyRequest || isNarrating || document.hidden) return;
    connectSessionSocket(activeGameId, socketUrlOverride || undefined);
    if (socket && socket.readyState === WebSocket.OPEN) {
      try {
        socket.send(JSON.stringify({ type: "sync", game_id: activeGameId }));
        return;
      } catch {
        // Fall back to HTTP snapshot fetch if socket send fails
      }
    }
    void loadExistingEncounter(activeGameId);
  }

  async function updateNarrative(params: {
    outcomeEvents: string[];
    status: string;
    pcCue?: string;
    monsterCue?: string;
    actorName?: string;
    targetName?: string;
    selectedAction?: CombatantAction;
  }) {
    const {
      outcomeEvents,
      status,
      pcCue,
      monsterCue,
      actorName,
      targetName,
      selectedAction,
    } = params;
    const gameId = sessionController.getGameId();
    const priorText = getStitchedNarrative();
    const activeStates = getActiveStates();
    const overallOutcome = resolveOverallOutcome(status, activeStates);

    try {
      // Set isNarrating inside the try so a failure in the floater cannot
      // leave the flag stuck and block deferred state_sync flushing.
      isNarrating = true;
      renderNarrativeBox();
      // Compute the visual cue once, show it locally, then relay the identical
      // cue to the rest of the party over the WebSocket so the "Old sage"
      // textbox appears on every client, not just the one that pressed Run.
      const narrationPayload = buildRunNarrationPayload({
        narrationId:
          typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        events: outcomeEvents,
        status,
        actorName,
        targetName,
        selectedAction,
        states: activeStates,
        overallOutcome,
      });
      // Record our own id before sending so the relayed echo is de-duped
      // instead of restarting the animation when it round-trips back to us.
      lastNarrationId = narrationPayload.narration_id;
      aiFloater.showFromCue({
        icon: narrationPayload.icon,
        badgeText: narrationPayload.badge_text,
        styleClass: narrationPayload.style_class,
        subText: narrationPayload.sub_text,
      });
      broadcastRunNarration(narrationPayload);

      const res = await fetch("/apis/narrate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          gameId,
          scenarioTitle:
            getSessionState().encounter_name ||
            sessionController.getSelectedScenario().title,
          roundNumber,
          status,
          events: outcomeEvents,
          combatants: activeStates,
          previousNarrative: priorText,
          pcCue: pcCue || undefined,
          monsterCue: monsterCue || undefined,
        }),
      });

      const result = (await res.json()) as {
        narrative?: string;
        narrative_entries?: unknown;
      };
      if (res.ok && typeof result.narrative === "string" && result.narrative.trim()) {
        const clean = result.narrative.trim();
        if (Array.isArray(result.narrative_entries) && result.narrative_entries.length > 0) {
          narrativeEntries = result.narrative_entries.filter(
            (item: unknown): item is string =>
              typeof item === "string" && item.trim().length > 0
          );
        } else if (
          narrativeEntries.length === 0 ||
          narrativeEntries[narrativeEntries.length - 1] !== clean
        ) {
          narrativeEntries = [...narrativeEntries, clean];
        }
      }
    } finally {
      await aiFloater.hideAfterMinDuration(3000);
      isNarrating = false;
      renderNarrativeBox();
      flushPendingStateSync();
    }
  }

  resolveBtn.addEventListener("click", async () => {
    const gameId = sessionController.getGameId();
    if (!gameId || isBusyRequest) return;
    let actorUserId = sessionController.getActorUserId();
    if (!actorUserId) {
      actorUserId = sessionStorage.getItem(`dnd_actor_${gameId}`) ?? "";
      if (actorUserId) {
        sessionController.setSessionIdentity({ actorUserId }, specs);
      }
    }
    syncSpecsWithStates();

    const actingCombatant = getNextCombatant("IN_PROGRESS");
    const actingSpec = actingCombatant
      ? specs.find((s) => s.id === actingCombatant.id)
      : undefined;
    const chosenActionIdx = Number(actionSelect.value || 0);
    const chosenTargetIdx = Number(targetSelect.value || 0);
    const chosenAction: CombatantAction | undefined = actingSpec?.actions?.[chosenActionIdx];
    const activeCue = turnCueInput.value.trim();
    const actingIsEnemy = actingCombatant
      ? isEnemyCombatant(actingCombatant)
      : false;
    const pcCue = actingCombatant && !actingIsEnemy ? activeCue : "";
    const monsterCue = actingCombatant && actingIsEnemy ? activeCue : "";

    isBusyRequest = true;
    renderControls("IN_PROGRESS");

    try {
      const res = await fetch("/apis/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "resolve",
          game_id: gameId,
          actor_user_id: actorUserId,
          action_index: chosenActionIdx,
          target_index: chosenTargetIdx,
          combatants: specs,
          pc_cue: pcCue || undefined,
          monster_cue: monsterCue || undefined,
        }),
      });

      const rawText = await res.text();
      let data: Partial<ResolveTurnResponse> & { error?: string; detail?: string } = {};
      try {
        data = JSON.parse(rawText);
      } catch {
        data = { error: rawText || `HTTP ${res.status}` };
      }

      if (!res.ok) {
        const msg = data.error ?? data.detail ?? JSON.stringify(data);
        turnEffectBox.textContent = `Error (${res.status}): ${msg}`;
        appendEvents([`Error (${res.status}): ${msg}`]);
        return;
      }

      roundNumber = data.round_number ?? roundNumber;
      maxRounds = data.max_rounds ?? maxRounds;
      turnIndex = data.turn_index ?? turnIndex;
      turnOrderIds = data.turn_order_ids ?? turnOrderIds;
      initiativeRolled = true;
      states = data.combatants ?? states;
      syncSpecsWithStates();

      const events = data.events ?? [];
      const nextStatus = data.status ?? "IN_PROGRESS";
      const targetName = resolveTargetNameForTurn(
        actingCombatant?.name,
        chosenTargetIdx,
        events
      );
      turnCueInput.value = "";
      updateTurnEffect(events);
      appendEvents(events);
      renderControls(nextStatus);
      spriteController.triggerTurnAnimations({
        gameId,
        roundNumber,
        turnIndex,
        states: getActiveStates(),
        latestEvents: events,
        combatantsList: document.body,
        selectedAction: chosenAction,
        status: nextStatus,
      });
      await updateNarrative({
        outcomeEvents: events,
        status: nextStatus,
        pcCue,
        monsterCue,
        actorName: actingCombatant?.name,
        targetName,
        selectedAction: chosenAction,
      });
    } finally {
      isBusyRequest = false;
      const activeGameId = sessionController.getGameId();
      renderControls(activeGameId ? "IN_PROGRESS" : "LOBBY");
      flushPendingStateSync();
      if (activeGameId) {
        void loadExistingEncounter(activeGameId);
      }
    }
  });

  createGameBtn.addEventListener("click", () => {
    sessionController.revealClaimSection();
    void createNewEncounter();
  });

  joinModeBtn.addEventListener("click", async () => {
    sessionController.revealClaimSection();
    sessionController.setMode("player", { focusInput: false, clearMessage: true });
    const typedId = normalizeGameCode(topGameIdInput.value);
    if (!typedId) {
      sessionController.setSessionMessage("Enter a 6-letter Game ID first.");
      topGameIdInput.focus();
      return;
    }
    joinModeBtn.disabled = true;
    try {
      const loaded = await loadExistingEncounter(typedId);
      if (!loaded) {
        sessionController.setSessionMessage(
          `Game "${typedId}" was not found or has expired.`
        );
      } else {
        await ensureSessionMember(typedId);
        sessionController.setSessionMessage(
          `Joined Game "${typedId}". Click + to claim an available character.`
        );
      }
    } finally {
      joinModeBtn.disabled = false;
    }
  });

  window.addEventListener("rpg:roster-updated", () => {
    if (!sessionController.getGameId()) return;
    renderControls(roundNumber > 0 ? "IN_PROGRESS" : "LOBBY");
  });

  window.addEventListener("rpg:roster-broadcast", ((
    e: CustomEvent<{
      gameId?: string;
      claimed_pcs?: unknown;
      active_npcs?: unknown;
      specs?: CombatantSpec[];
    }>
  ) => {
    const activeGameId = sessionController.getGameId();
    const targetId = normalizeGameCode(e.detail?.gameId || activeGameId);
    if (!targetId) return;

    sendOrQueueRosterBroadcast(
      {
        type: "roster_update",
        game_id: targetId,
        claimed_pcs: e.detail?.claimed_pcs ?? [],
        active_npcs: e.detail?.active_npcs ?? [],
        combatants: e.detail?.specs ?? specs,
      },
      targetId
    );
  }) as EventListener);

  // Feature: clicking any displayed character icon (Claim Characters pill badge
  // or roster/combat sprite) opens the Character Info modal. Event delegation
  // keeps this working for dynamically re-rendered icons without re-binding.
  const resolveSpecById = (id: string): CombatantSpec | undefined =>
    specs.find((s) => s.id === id) ??
    sessionController.getSnapshot().specs.find((s) => s.id === id);

  document.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    const icon = target?.closest?.(
      "[data-char-info-id], [data-combatant-id]"
    ) as HTMLElement | null;
    if (!icon) return;
    const id = icon.dataset.charInfoId || icon.dataset.combatantId || "";
    if (!id) return;
    characterModal.open(resolveSpecById(id));
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const target = e.target as HTMLElement | null;
    const icon = target?.closest?.(
      "[data-char-info-id], [data-combatant-id]"
    ) as HTMLElement | null;
    if (!icon) return;
    e.preventDefault();
    const id = icon.dataset.charInfoId || icon.dataset.combatantId || "";
    if (id) characterModal.open(resolveSpecById(id));
  });

  window.addEventListener("rpg:initiative-roll", ((e: CustomEvent<InitiativeRollResult>) => {
    if (!e.detail) return;
    initiativeModal.show(e.detail);
  }) as EventListener);

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      triggerEventSync();
    }
  });

  window.addEventListener("focus", () => {
    triggerEventSync();
  });

  window.addEventListener("beforeunload", closeSessionSocket);

  const urlGameId = sessionController.getUrlSessionCode();
  if (urlGameId) {
    topGameIdInput.value = urlGameId;
    sessionController.setSessionIdentity({
      gameId: urlGameId,
      mode: "player",
      syncUrl: false,
      revealClaimSection: true,
    });
    void loadExistingEncounter(urlGameId).then(async (loaded) => {
      if (!loaded) {
        enterLobbyState(
          `Game "${urlGameId}" was not found or has expired. Select Game Master to create a game or enter a valid Game ID.`
        );
      } else {
        await ensureSessionMember(urlGameId);
      }
    });
  } else {
    enterLobbyState();
  }
}
