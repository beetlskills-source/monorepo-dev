import { formatCharacterStatsLine } from "./combatantModal";
import type { CharacterModalController } from "./combatantModal";
import type { TurnAnimationController } from "./combatTurnEffects";
import {
  getGameSessionController,
  type GameSessionController,
} from "./gameSession";
import type {
  CombatantSpec,
  RosterCharacterSelection,
  StoredGameState,
} from "./apis/turn";

export interface ClaimRowDraft {
  id: string;
  combatantId: string;
  /** True once this row's claim has been confirmed for this combatant */
  isAdded: boolean;
}

type ClaimRowActionState = "remove" | "held_by_others" | "add";

export interface ClaimPanelDeps {
  claimRowsContainer: HTMLElement | null;
  addClaimRowBtn: HTMLButtonElement | null;
  joinStatus: HTMLElement | null;
  topGameIdInput: HTMLInputElement | null;
  topSessionMessage: HTMLElement | null;
  spriteController: TurnAnimationController;
  characterModal: CharacterModalController;
  normalizeCode: (value: string) => string;
  getGameId: () => string;
  getActorUserId: () => string;
  setActorUserId: (id: string) => void;
  getSpecs: () => CombatantSpec[];
  setSpecs: (nextSpecs: CombatantSpec[]) => void;
  rebuildStatesFromSpecs: (currentSpecs: CombatantSpec[]) => void;
  getClaimRows: () => ClaimRowDraft[];
  setClaimRows: (rows: ClaimRowDraft[]) => void;
  getIsBusyRequest: () => boolean;
  setIsBusyRequest: (busy: boolean) => void;
  getNarrativeEntries: () => string[];
  applyStoredState: (
    id: string,
    state: StoredGameState,
    options?: {
      createdGmId?: string;
      fallbackEntries?: string[];
      fallbackNarrative?: string;
      wsUrl?: string;
    }
  ) => void;
  loadExistingEncounter: (existingId: string) => Promise<boolean>;
  renderControls: (status?: string) => void;
  sessionController?: GameSessionController;
}

export interface ClaimPanelController {
  getClaimablePlayers: () => CombatantSpec[];
  getSelectedPlayerCharacters: () => CombatantSpec[];
  buildClaimRowsForSession: (
    combatantList: CombatantSpec[],
    currentActorId: string
  ) => ClaimRowDraft[];
  syncClaimRowsWithSpecs: () => void;
  renderClaimRows: () => void;
  bindAddRowButton: () => void;
}

export function createClaimPanelController(deps: ClaimPanelDeps): ClaimPanelController {
  const {
    claimRowsContainer,
    addClaimRowBtn,
    joinStatus,
    topGameIdInput,
    topSessionMessage,
    spriteController,
    characterModal,
    normalizeCode,
    getGameId,
    getActorUserId,
    setActorUserId,
    getSpecs,
    setSpecs,
    rebuildStatesFromSpecs,
    getClaimRows,
    setClaimRows,
    getIsBusyRequest,
    setIsBusyRequest,
    getNarrativeEntries,
    applyStoredState,
    loadExistingEncounter,
    renderControls,
    sessionController = getGameSessionController(),
  } = deps;

  function setStatusText(el: HTMLElement | null, text: string) {
    if (el) {
      el.textContent = text;
    }
  }

  function isPlayerRole(role: string | undefined): boolean {
    const normalized = (role ?? "player").toLowerCase();
    return normalized === "player";
  }

  function isNpcOrMonsterRole(role: string | undefined): boolean {
    const normalized = (role ?? "").toLowerCase();
    return normalized === "monster" || normalized === "npc";
  }

  function getClaimablePlayers(): CombatantSpec[] {
    return getSpecs().filter(
      (c) =>
        isPlayerRole(c.role) &&
        (!c.owner_user_id || sessionController.isCombatantSelected(c))
    );
  }

  function getSelectedPlayerCharacters(): CombatantSpec[] {
    const rows = getClaimRows();
    const selectedIds = new Set(
      rows.filter((r) => r.combatantId && r.isAdded).map((r) => r.combatantId)
    );
    return getSpecs().filter(
      (c) =>
        isPlayerRole(c.role) &&
        sessionController.isCombatantSelected(c) &&
        (selectedIds.has(c.id) || Boolean(c.owner_user_id))
    );
  }

  function buildClaimRowsForSession(
    combatantList: CombatantSpec[],
    currentActorId: string
  ): ClaimRowDraft[] {
    return combatantList
      .filter(
        (c) =>
          isPlayerRole(c.role) &&
          sessionController.isCombatantSelected(c) &&
          Boolean(c.owner_user_id)
      )
      .map((c) => ({
        id: crypto.randomUUID(),
        combatantId: c.id,
        isAdded: Boolean(currentActorId && c.owner_user_id === currentActorId),
      }));
  }

  function getClaimRowActionState(
    row: ClaimRowDraft,
    combatantId: string
  ): ClaimRowActionState {
    if (!combatantId) return "add";
    const spec = getSpecs().find((c) => c.id === combatantId);
    if (!spec) return row.isAdded ? "remove" : "add";

    if (!spec.owner_user_id) {
      return "add";
    }

    const actorUserId = getActorUserId();
    if (actorUserId && spec.owner_user_id === actorUserId) {
      return "remove";
    }

    return "held_by_others";
  }

  function syncClaimRowsWithSpecs() {
    const gameId = getGameId();
    const actorUserId = getActorUserId();
    const specs = getSpecs();
    let rows = [...getClaimRows()];

    if (gameId) {
      const existingCombatantIds = new Set(rows.map((r) => r.combatantId).filter(Boolean));
      const claimedSpecs = specs.filter(
        (c) =>
          isPlayerRole(c.role) &&
          sessionController.isCombatantSelected(c) &&
          Boolean(c.owner_user_id) &&
          !existingCombatantIds.has(c.id)
      );

      if (claimedSpecs.length > 0) {
        const addedRows = claimedSpecs.map((c) => ({
          id: crypto.randomUUID(),
          combatantId: c.id,
          isAdded: Boolean(actorUserId && c.owner_user_id === actorUserId),
        }));
        rows = [...rows, ...addedRows];
        setClaimRows(rows);
      } else if (rows.length === 0) {
        const restored = buildClaimRowsForSession(specs, actorUserId);
        if (restored.length > 0) {
          rows = restored;
          setClaimRows(rows);
        }
      }
    }

    rows.forEach((row) => {
      if (!row.combatantId) return;
      const spec = specs.find((c) => c.id === row.combatantId);
      if (!spec?.owner_user_id) {
        row.isAdded = false;
      } else if (actorUserId && spec.owner_user_id === actorUserId) {
        row.isAdded = true;
      } else {
        row.isAdded = false;
      }
    });
  }

  function buildClaimedPcPayload(): RosterCharacterSelection[] {
    const specsById = new Map(getSpecs().map((c) => [c.id, c]));
    return getClaimRows()
      .filter((r) => r.combatantId && r.isAdded)
      .map((r) => {
        const spec = specsById.get(r.combatantId);
        return {
          id: r.combatantId,
          name: spec?.name ?? r.combatantId,
          claimedBy: spec?.owner_user_id ?? (getActorUserId() || undefined),
        };
      });
  }

  async function broadcastSelectedRoster(targetGameId: string, actorId: string) {
    const normalizedId = normalizeCode(targetGameId);
    if (!normalizedId) return;

    const claimedPcs = buildClaimedPcPayload();
    const activeNpcs: RosterCharacterSelection[] = getSpecs()
      .filter(
        (c) =>
          isNpcOrMonsterRole(c.role) &&
          sessionController.isCombatantSelected(c)
      )
      .map((c) => ({
        id: c.id,
        name: c.name,
        claimedBy: c.owner_user_id ?? "gm",
      }));

    try {
      const res = await fetch("/apis/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "roster",
          game_id: normalizedId,
          actor_user_id: actorId || undefined,
          claimed_pcs: claimedPcs,
          active_npcs: activeNpcs,
          combatants: getSpecs(),
        }),
      });

      if (res.ok) {
        const data = (await res.json()) as {
          state?: StoredGameState;
          ws_url?: string;
        };
        if (data.state) {
          applyStoredState(normalizedId, data.state, {
            fallbackEntries: getNarrativeEntries(),
            wsUrl: data.ws_url,
          });
        }
      }
    } catch {
      // WebSocket sync will reconcile when connected
    }

    window.dispatchEvent(
      new CustomEvent("rpg:roster-updated", {
        detail: {
          gameId: normalizedId,
          claimed_pcs: claimedPcs,
          active_npcs: activeNpcs,
          claimedPCs: claimedPcs,
          activeNPCs: activeNpcs,
          specs: getSpecs(),
        },
      })
    );
  }

  function createHpBadge(spec: CombatantSpec | undefined): HTMLSpanElement {
    const badge = document.createElement("span");
    badge.className = "claim-hp-badge";
    if (!spec) {
      badge.textContent = "HP: —/—";
      return badge;
    }
    const currentHp = spec.current_hp ?? spec.max_hp;
    const maxHp = spec.max_hp;
    badge.textContent = `HP: ${currentHp}/${maxHp}`;
    if (currentHp <= 0) {
      badge.classList.add("hp-zero");
    } else if (currentHp <= Math.floor(maxHp * 0.5)) {
      badge.classList.add("hp-low");
    } else {
      badge.classList.add("hp-healthy");
    }
    return badge;
  }

  function applyLocalUnclaimToSpecs(combatantId: string, userId: string) {
    const updatedSpecs = getSpecs().map((c) => {
      if (c.id !== combatantId) return c;
      return {
        ...c,
        owner_user_id: !userId || c.owner_user_id === userId ? null : c.owner_user_id,
        controllers: [],
      };
    });
    setSpecs(updatedSpecs);
    rebuildStatesFromSpecs(updatedSpecs);
  }

  async function releaseClaimToCommonPool(row: ClaimRowDraft) {
    const gameId = getGameId();
    const targetGameId = normalizeCode(topGameIdInput?.value || gameId);
    const releasedId = row.combatantId;
    const releasedSpec = getSpecs().find((c) => c.id === releasedId);
    const currentActorId =
      getActorUserId() ||
      (targetGameId ? sessionStorage.getItem(`dnd_actor_${targetGameId}`) ?? "" : "");

    setClaimRows(getClaimRows().filter((r) => r.id !== row.id));

    if (releasedId) {
      applyLocalUnclaimToSpecs(releasedId, currentActorId);
      sessionController.removeCharacterFromRoster(releasedId, "pc", {
        syncBackend: false,
        unclaimUserId: currentActorId,
      });
    }

    if (!targetGameId || !releasedId || !currentActorId) {
      if (releasedSpec?.name) {
        setStatusText(joinStatus, `Removed ${releasedSpec.name}; it is now available.`);
      }
      renderControls(gameId ? "IN_PROGRESS" : "LOBBY");
      return;
    }

    setIsBusyRequest(true);
    renderControls(gameId ? "IN_PROGRESS" : "LOBBY");
    try {
      const res = await fetch("/apis/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "unclaim",
          game_id: targetGameId,
          combatant_id: releasedId,
          user_id: currentActorId,
        }),
      });

      if (res.ok) {
        const data = (await res.json()) as { state?: StoredGameState; ws_url?: string };
        if (data.state) {
          applyStoredState(targetGameId, data.state, {
            fallbackEntries: getNarrativeEntries(),
            wsUrl: data.ws_url,
          });
        }
      }

      await broadcastSelectedRoster(targetGameId, currentActorId);

      setStatusText(
        joinStatus,
        releasedSpec?.name
          ? `Removed ${releasedSpec.name} — now available to claim.`
          : "Claim removed — now available to claim."
      );
    } catch {
      setStatusText(
        joinStatus,
        releasedSpec?.name
          ? `Removed ${releasedSpec.name} — now available to claim.`
          : "Claim removed — now available to claim."
      );
    } finally {
      setIsBusyRequest(false);
      renderControls(getGameId() ? "IN_PROGRESS" : "LOBBY");
    }
  }

  async function confirmClaimRows(rowsToConfirm: ClaimRowDraft[]) {
    const gameId = getGameId();
    const targetGameId = normalizeCode(topGameIdInput?.value || gameId);
    if (!targetGameId) {
      setStatusText(topSessionMessage, "Enter a Game ID to join.");
      return;
    }

    if (topGameIdInput) {
      topGameIdInput.value = targetGameId;
    }
    const existingActor = sessionStorage.getItem(`dnd_actor_${targetGameId}`) ?? "";
    setIsBusyRequest(true);
    renderControls(gameId ? "IN_PROGRESS" : "LOBBY");
    try {
      let latestState: StoredGameState | undefined;
      let latestWsUrl: string | undefined;
      let currentActorId = existingActor;
      const addedNamesThisSubmit: string[] = [];

      const validRows = rowsToConfirm.filter(
        (r) => r.combatantId && getClaimRowActionState(r, r.combatantId) === "add"
      );
      if (validRows.length === 0) {
        setStatusText(joinStatus, "Select an available character to claim.");
        return;
      }

      for (const row of validRows) {
        const targetSpec = getSpecs().find((c) => c.id === row.combatantId);
        if (targetSpec?.owner_user_id && targetSpec.owner_user_id !== currentActorId) {
          setStatusText(
            joinStatus,
            `${targetSpec.name} is currently unavailable (held by others).`
          );
          return;
        }

        const displayName = targetSpec?.name || "Player";
        const res = await fetch("/apis/turn", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "join",
            game_id: targetGameId,
            display_name: displayName,
            combatant_id: row.combatantId,
            user_id: currentActorId || undefined,
            takeover: false,
          }),
        });

        const rawText = await res.text();
        let data: Record<string, unknown> = {};
        try {
          data = JSON.parse(rawText);
        } catch {
          data = { error: rawText || `HTTP ${res.status}` };
        }

        if (!res.ok) {
          const msg =
            (typeof data.error === "string" && data.error) ||
            (typeof data.detail === "string" && data.detail) ||
            `HTTP ${res.status}`;
          setStatusText(joinStatus, `Claim failed: ${msg}`);
          return;
        }

        if (typeof data.user_id === "string" && data.user_id) {
          currentActorId = data.user_id;
          setActorUserId(currentActorId);
          sessionStorage.setItem(`dnd_actor_${targetGameId}`, currentActorId);
        }
        if (typeof data.ws_url === "string" && data.ws_url) {
          latestWsUrl = data.ws_url;
        }
        if (data.state) {
          latestState = data.state as StoredGameState;
        }
        row.isAdded = true;
        if (targetSpec?.name) {
          addedNamesThisSubmit.push(targetSpec.name);
        }
      }

      if (latestState) {
        applyStoredState(targetGameId, latestState, {
          fallbackEntries: getNarrativeEntries(),
          wsUrl: latestWsUrl,
        });
      } else {
        await loadExistingEncounter(targetGameId);
      }

      await broadcastSelectedRoster(targetGameId, currentActorId);

      const ownedNow = getSpecs()
        .filter((c) => isPlayerRole(c.role) && c.owner_user_id === currentActorId)
        .map((c) => c.name);
      setStatusText(
        joinStatus,
        ownedNow.length > 0
          ? `Claimed ${addedNamesThisSubmit.join(", ")} (now unavailable to others). You own: ${ownedNow.join(", ")}.`
          : `Joined Game ${targetGameId} as Guest — no characters claimed.`
      );
    } finally {
      setIsBusyRequest(false);
      renderControls(getGameId() ? "IN_PROGRESS" : "LOBBY");
    }
  }

  function renderClaimRows() {
    const claimable = getClaimablePlayers();
    const actorUserId = getActorUserId();
    const isBusyRequest = getIsBusyRequest();
    const claimRows = getClaimRows();

    const selectedIdsInOtherRows = (currentRowId: string) =>
      new Set(
        claimRows
          .filter((r) => r.id !== currentRowId && r.combatantId)
          .map((r) => r.combatantId)
      );

    claimRows.forEach((row) => {
      const usedElsewhere = selectedIdsInOtherRows(row.id);
      const optionsForRow = claimable.filter(
        (p) => p.id === row.combatantId || !usedElsewhere.has(p.id)
      );
      if (
        (!row.combatantId || !optionsForRow.some((p) => p.id === row.combatantId)) &&
        optionsForRow.length > 0
      ) {
        row.combatantId = optionsForRow[0].id;
      }
    });

    if (claimRowsContainer) {
      claimRowsContainer.innerHTML = "";
      claimRows.forEach((row) => {
        const rowEl = document.createElement("div");
        rowEl.className = "claim-row";

        const selectEl = document.createElement("select");
        selectEl.className = "claim-character-select";
        selectEl.setAttribute("aria-label", "Claim Character");
        const usedElsewhere = selectedIdsInOtherRows(row.id);
        const optionsForRow = claimable.filter(
          (p) => p.id === row.combatantId || !usedElsewhere.has(p.id)
        );

        optionsForRow.forEach((p) => {
          const opt = document.createElement("option");
          opt.value = p.id;
          const statusLabel = p.owner_user_id
            ? p.owner_user_id === actorUserId
              ? "Owned by you"
              : "Unavailable - held by others"
            : "Available";
          opt.textContent = `${p.name} (${statusLabel})`;
          selectEl.appendChild(opt);
        });
        if (row.combatantId) {
          selectEl.value = row.combatantId;
        }

        const getCurrentRowSpec = () =>
          getSpecs().find((c) => c.id === row.combatantId) ?? optionsForRow[0];
        const currentSpec = getCurrentRowSpec();

        let avatarImg = spriteController.createSpriteAvatar(
          currentSpec?.name,
          currentSpec?.role ?? "player",
          "sm"
        );
        let syncAvatarTrigger = characterModal.attachClaimTrigger(avatarImg, getCurrentRowSpec);

        const statsSpan = document.createElement("span");
        statsSpan.className = "claim-stat-strip";
        statsSpan.textContent = formatCharacterStatsLine(currentSpec);

        let hpBadge = createHpBadge(currentSpec);

        const rowActionBtn = document.createElement("button");
        rowActionBtn.type = "button";
        rowActionBtn.className = "secondary small-btn";

        const syncRowButton = () => {
          const actionState = getClaimRowActionState(row, row.combatantId);
          rowActionBtn.classList.toggle("is-held", actionState === "held_by_others");

          if (!row.combatantId) {
            rowActionBtn.textContent = "Add";
            rowActionBtn.title = "Select an available character to claim";
            rowActionBtn.disabled = true;
            return;
          }
          if (actionState === "remove") {
            rowActionBtn.textContent = "Remove";
            rowActionBtn.title = "Drop your claim so this character becomes available";
            rowActionBtn.disabled = getIsBusyRequest();
          } else if (actionState === "held_by_others") {
            rowActionBtn.textContent = "Unavailable";
            rowActionBtn.title =
              "Unavailable - held by others. The current owner must remove their claim first.";
            rowActionBtn.disabled = true;
          } else {
            rowActionBtn.textContent = "Add";
            rowActionBtn.title = "Claim this available character";
            rowActionBtn.disabled = getIsBusyRequest();
          }
        };

        selectEl.addEventListener("change", () => {
          row.combatantId = selectEl.value;
          const picked = getSpecs().find((c) => c.id === row.combatantId);
          row.isAdded = Boolean(getActorUserId() && picked?.owner_user_id === getActorUserId());

          const updatedAvatar = spriteController.createSpriteAvatar(
            picked?.name,
            picked?.role ?? "player",
            "sm"
          );
          avatarImg.replaceWith(updatedAvatar);
          avatarImg = updatedAvatar;
          syncAvatarTrigger = characterModal.attachClaimTrigger(avatarImg, getCurrentRowSpec);
          syncAvatarTrigger();

          statsSpan.textContent = formatCharacterStatsLine(picked);
          const updatedBadge = createHpBadge(picked);
          hpBadge.replaceWith(updatedBadge);
          hpBadge = updatedBadge;
          syncRowButton();
        });

        rowActionBtn.addEventListener("click", () => {
          if (!row.combatantId || getIsBusyRequest()) return;
          const actionState = getClaimRowActionState(row, row.combatantId);
          if (actionState === "remove") {
            void releaseClaimToCommonPool(row);
          } else if (actionState === "add") {
            void confirmClaimRows([row]);
          }
        });

        syncRowButton();

        rowEl.appendChild(avatarImg);
        rowEl.appendChild(selectEl);
        rowEl.appendChild(statsSpan);
        rowEl.appendChild(hpBadge);
        rowEl.appendChild(rowActionBtn);

        claimRowsContainer.appendChild(rowEl);
      });
    }

    if (addClaimRowBtn) {
      const claimedIds = new Set(claimRows.map((r) => r.combatantId).filter(Boolean));
      const remainingClaimable = claimable.filter((p) => !claimedIds.has(p.id)).length;
      addClaimRowBtn.disabled =
        !getGameId() || remainingClaimable <= 0 || claimable.length === 0 || isBusyRequest;
    }
  }

  function bindAddRowButton() {
    if (!addClaimRowBtn) return;
    addClaimRowBtn.addEventListener("click", () => {
      if (!getGameId() || getIsBusyRequest()) return;
      const claimable = getClaimablePlayers();
      const used = new Set(getClaimRows().map((r) => r.combatantId).filter(Boolean));
      const nextFree = claimable.find((p) => !used.has(p.id));
      if (!nextFree) return;
      setClaimRows([
        ...getClaimRows(),
        {
          id: crypto.randomUUID(),
          combatantId: nextFree.id,
          isAdded: false,
        },
      ]);
      renderClaimRows();
    });
  }

  return {
    getClaimablePlayers,
    getSelectedPlayerCharacters,
    buildClaimRowsForSession,
    syncClaimRowsWithSpecs,
    renderClaimRows,
    bindAddRowButton,
  };
}