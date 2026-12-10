import { getCombatantSpriteUrl } from "./combatantSprites";
import {
  getGameSessionController,
  type GameSessionController,
} from "./gameSession";
import type { CombatantAction, CombatantState } from "./apis/turn";

export type ActionOutcomeKind =
  | "miss"
  | "crit"
  | "hit"
  | "condition"
  | "defeat"
  | "victory"
  | "default";

export type OverallOutcomeKind = "VICTORY" | "DEFEAT" | "NONE";

export interface ActionVisualCue {
  icon: string;
  badgeText: string;
  styleClass: string;
  outcome: ActionOutcomeKind;
}

export interface TurnAnimationController {
  createSpriteAvatar: (
    name: string | undefined,
    role: string | undefined,
    sizeClass?: "sm" | "md" | "lg",
    combatantId?: string
  ) => HTMLImageElement;
  triggerTurnAnimations: (params: {
    gameId: string;
    roundNumber: number;
    turnIndex: number;
    states: CombatantState[];
    latestEvents: string[];
    combatantsList: HTMLElement;
    selectedAction?: CombatantAction;
    status?: string;
    sessionController?: GameSessionController;
  }) => void;
  triggerOverallOutcomeEffect: (params: {
    gameId: string;
    status: string;
    states: CombatantState[];
    anchorElement: HTMLElement;
    sessionController?: GameSessionController;
  }) => OverallOutcomeKind;
  clearOverallOutcomeEffect: (anchorElement?: HTMLElement) => void;
  resetAnimationKey: () => void;
}

export interface AiFloaterController {
  showForAction: (params: {
    actorName?: string;
    targetName?: string;
    action?: CombatantAction;
    events?: string[];
    states?: CombatantState[];
    customLabel?: string;
    overallOutcome?: OverallOutcomeKind;
  }) => void;
  hideAfterMinDuration: (minMs?: number) => Promise<void>;
  hideImmediately: () => void;
}

const OLD_SAGE_TURN_LINES = [
  "Old sage writing it out...",
  "Old sage penning it down...",
  "Old sage sighs in relief, and puts this to record...",
  "Old sage dips his pen and jots it down...",
  "Old sage adjusts his glasses and writes it down...",
];

const OLD_SAGE_VICTORY_LINES = [
  "Old sage smiles and writes down the big win...",
  "Old sage sighs in relief, and records the victory...",
];

const OLD_SAGE_DEFEAT_LINES = [
  "Old sage frowns and writes down how the fight ended...",
  "Old sage shakes his head and puts this tough loss to record...",
];

let sageLineCursor = 0;

function pickOldSageLine(overallOutcome: OverallOutcomeKind): string {
  if (overallOutcome === "VICTORY") {
    const line = OLD_SAGE_VICTORY_LINES[sageLineCursor % OLD_SAGE_VICTORY_LINES.length];
    sageLineCursor += 1;
    return line;
  }
  if (overallOutcome === "DEFEAT") {
    const line = OLD_SAGE_DEFEAT_LINES[sageLineCursor % OLD_SAGE_DEFEAT_LINES.length];
    sageLineCursor += 1;
    return line;
  }
  const line = OLD_SAGE_TURN_LINES[sageLineCursor % OLD_SAGE_TURN_LINES.length];
  sageLineCursor += 1;
  return line;
}

function getSelectedStatesOnly(
  states: CombatantState[],
  sessionController?: GameSessionController
): CombatantState[] {
  const controller = sessionController ?? getGameSessionController();
  const filtered = states.filter((c) => controller.isCombatantSelected(c));
  return filtered.length > 0 || states.length === 0 ? filtered : states;
}

export function resolveOverallOutcome(
  status: string | undefined,
  states: CombatantState[],
  sessionController?: GameSessionController
): OverallOutcomeKind {
  const normalized = (status ?? "").trim().toUpperCase();
  if (!normalized || normalized === "IN_PROGRESS" || normalized === "LOBBY") {
    return "NONE";
  }

  if (
    normalized.includes("VICTORY") ||
    normalized.includes("WIN") ||
    normalized.includes("WON") ||
    normalized.includes("PLAYER")
  ) {
    return "VICTORY";
  }

  if (
    normalized.includes("DEFEAT") ||
    normalized.includes("LOSE") ||
    normalized.includes("LOST") ||
    normalized.includes("MONSTER") ||
    normalized.includes("TIMEOUT") ||
    normalized.includes("MAX_ROUNDS")
  ) {
    return "DEFEAT";
  }

  const activeStates = getSelectedStatesOnly(states, sessionController);
  const alivePcs = activeStates.filter(
    (c) => (c.role ?? "player").toLowerCase() === "player" && c.is_alive
  );
  const aliveMonsters = activeStates.filter((c) => {
    const r = (c.role ?? "").toLowerCase();
    return (r === "monster" || r === "npc") && c.is_alive;
  });

  if (aliveMonsters.length === 0 && alivePcs.length > 0) {
    return "VICTORY";
  }
  if (alivePcs.length === 0) {
    return "DEFEAT";
  }
  return "NONE";
}

function detectConditionName(
  events: string[] | undefined,
  states?: CombatantState[],
  targetName?: string
): string | undefined {
  const knownConditions = [
    "burning",
    "poisoned",
    "dodging",
    "stunned",
    "paralyzed",
    "frightened",
    "blinded",
    "restrained",
    "prone",
    "charmed",
  ];

  const text = (events ?? []).join(" ").toLowerCase();
  for (const cond of knownConditions) {
    if (text.includes(cond)) {
      return `${cond.charAt(0).toUpperCase()}${cond.slice(1)}!`;
    }
  }

  if (targetName && states && states.length > 0) {
    const targetState = states.find(
      (c) => c.name.toLowerCase() === targetName.toLowerCase()
    );
    if (targetState && targetState.conditions.length > 0) {
      const latest = targetState.conditions[targetState.conditions.length - 1];
      const clean = latest.replace(/!+$/, "");
      return `${clean.charAt(0).toUpperCase()}${clean.slice(1)}!`;
    }
  }

  if (text.includes("condition")) {
    return "Condition!";
  }

  return undefined;
}

function detectOutcomeFromEvents(
  events: string[] | undefined,
  overallOutcome: OverallOutcomeKind = "NONE",
  states?: CombatantState[],
  targetName?: string
): { outcome: ActionOutcomeKind; conditionLabel?: string } {
  if (overallOutcome === "VICTORY") return { outcome: "victory" };
  if (overallOutcome === "DEFEAT") return { outcome: "defeat" };

  const text = (events ?? []).join(" ").toLowerCase();
  if (!text) return { outcome: "default" };
  if (
    text.includes("defeated") ||
    text.includes("knocked out") ||
    text.includes("fallen") ||
    text.includes("0 hp")
  ) {
    return { outcome: "defeat" };
  }
  if (
    text.includes("critical") ||
    text.includes("crit!") ||
    text.includes("nat 20") ||
    text.includes("natural 20")
  ) {
    return { outcome: "crit" };
  }
  if (
    text.includes("miss") ||
    text.includes("misses") ||
    text.includes("missed") ||
    text.includes("dodges") ||
    text.includes("evades")
  ) {
    return { outcome: "miss" };
  }

  const conditionLabel = detectConditionName(events, states, targetName);
  if (conditionLabel) {
    return { outcome: "condition", conditionLabel };
  }

  if (text.includes("damage") || text.includes("hit") || text.includes("hp")) {
    return { outcome: "hit" };
  }
  return { outcome: "default" };
}

function formatEncounterHeadline(params: {
  actorName?: string;
  targetName?: string;
  moveLabel: string;
  outcome: ActionOutcomeKind;
  overallOutcome: OverallOutcomeKind;
  conditionLabel?: string;
}): string {
  if (params.overallOutcome === "VICTORY") {
    return "VICTORY! All foes cleared — the party wins!";
  }
  if (params.overallOutcome === "DEFEAT") {
    return "DEFEAT! The party has fallen in battle.";
  }

  const actor = params.actorName?.trim() || "Someone";
  const target = params.targetName?.trim() || "";
  const move = params.moveLabel;

  if (params.outcome === "defeat") {
    return target
      ? `${target} is DEFEATED by ${actor}'s ${move}!`
      : `${actor}'s ${move} scores a knockout!`;
  }

  if (params.outcome === "crit") {
    return target
      ? `CRITICAL! ${actor} lands ${move} on ${target}`
      : `CRITICAL! ${actor} lands ${move}`;
  }

  if (params.outcome === "miss") {
    return target
      ? `${actor} tries ${move} on ${target} — Miss!`
      : `${actor} tries ${move} — Miss!`;
  }

  if (params.outcome === "condition") {
    const conditionTag = params.conditionLabel || "Condition!";
    return target
      ? `${actor} inflicts ${conditionTag} on ${target}`
      : `${actor} inflicts ${conditionTag}`;
  }

  return target
    ? `${actor} uses ${move} against ${target}`
    : `${actor} uses ${move}`;
}

export function getActionVisualCue(
  action?: CombatantAction,
  events?: string[],
  actorName?: string,
  targetName?: string,
  overallOutcome: OverallOutcomeKind = "NONE",
  states?: CombatantState[]
): ActionVisualCue {
  const { outcome, conditionLabel } = detectOutcomeFromEvents(
    events,
    overallOutcome,
    states,
    targetName
  );
  const nameLower = (action?.name ?? "").toLowerCase();
  const typeUpper = (action?.damage_type ?? "").toUpperCase();
  const isSpell = action?.kind === "spell";

  let icon = isSpell ? "SPL" : "ATK";
  let styleClass = isSpell ? "fx-spell" : "fx-weapon";

  if (nameLower.includes("bow") || nameLower.includes("arrow") || typeUpper === "PIERCING") {
    icon = "BOW";
    styleClass = "fx-ranged";
  } else if (
    nameLower.includes("sword") ||
    nameLower.includes("dirk") ||
    nameLower.includes("dagger") ||
    nameLower.includes("axe") ||
    typeUpper === "SLASHING"
  ) {
    icon = "BLD";
    styleClass = "fx-melee";
  } else if (
    nameLower.includes("maul") ||
    nameLower.includes("slam") ||
    typeUpper === "BLUDGEONING"
  ) {
    icon = "HMR";
    styleClass = "fx-blunt";
  }

  if (isSpell || typeUpper === "FIRE" || nameLower.includes("fire") || nameLower.includes("cinder")) {
    if (typeUpper === "FIRE" || nameLower.includes("fire") || nameLower.includes("cinder")) {
      icon = "FIR";
      styleClass = "fx-fire";
    } else if (typeUpper === "COLD" || nameLower.includes("frost")) {
      icon = "FRT";
      styleClass = "fx-frost";
    } else if (typeUpper === "POISON" || nameLower.includes("venom") || nameLower.includes("brine")) {
      icon = "PSN";
      styleClass = "fx-poison";
    } else {
      icon = "ARC";
      styleClass = "fx-spell";
    }
  } else if (typeUpper === "POISON" || nameLower.includes("venom") || nameLower.includes("brine")) {
    icon = "TOX";
    styleClass = "fx-poison";
  }

  const moveLabel = action?.name || (isSpell ? "Spell" : "Attack");
  const badgeText = formatEncounterHeadline({
    actorName,
    targetName,
    moveLabel,
    outcome,
    overallOutcome,
    conditionLabel,
  });

  if (outcome === "victory") {
    return {
      icon: "WIN",
      badgeText,
      styleClass: `${styleClass} fx-outcome-victory`,
      outcome,
    };
  }

  if (outcome === "defeat") {
    return {
      icon: "KO",
      badgeText,
      styleClass: `${styleClass} fx-outcome-defeat`,
      outcome,
    };
  }

  if (outcome === "crit") {
    return {
      icon: "CRIT",
      badgeText,
      styleClass: `${styleClass} fx-outcome-crit`,
      outcome,
    };
  }

  if (outcome === "miss") {
    return {
      icon: "MISS",
      badgeText,
      styleClass: `${styleClass} fx-outcome-miss`,
      outcome,
    };
  }

  if (outcome === "condition") {
    return {
      icon: (conditionLabel || "EFF").replace(/!$/, ""),
      badgeText,
      styleClass: `${styleClass} fx-outcome-condition`,
      outcome,
    };
  }

  if (outcome === "hit") {
    return {
      icon,
      badgeText,
      styleClass: `${styleClass} fx-outcome-hit`,
      outcome,
    };
  }

  return {
    icon,
    badgeText,
    styleClass,
    outcome,
  };
}

export function createTurnAnimationController(): TurnAnimationController {
  let lastAnimatedKey = "";
  let lastOutcomeKey = "";

  const styleId = "combatant-sprite-anim-styles";
  if (!document.getElementById(styleId)) {
    const style = document.createElement("style");
    style.id = styleId;
    style.textContent = `
      .combatant-sprite {
        width: 36px;
        height: 42px;
        object-fit: cover;
        border-radius: 8px;
        flex-shrink: 0;
        transition: transform 0.2s ease, filter 0.2s ease, opacity 0.2s ease;
      }
      .combatant-sprite-sm {
        width: 30px;
        height: 35px;
        border-radius: 6px;
      }
      .combatant-sprite-lg {
        width: 44px;
        height: 52px;
        border-radius: 8px;
      }
      .combatant-defeated .combatant-sprite {
        filter: grayscale(1);
        opacity: 0.5;
      }
      .combatant-defeated-flash {
        animation: combatantDropDefeat 0.65s ease-out;
      }
      .next-turn-banner .next-turn-inner {
        display: flex;
        align-items: center;
        gap: 0.65rem;
      }
      .combatants-list li {
        display: flex;
        align-items: center;
        gap: 0.6rem;
      }
      .claim-row {
        display: flex;
        align-items: center;
        gap: 0.5rem;
      }
      .encounter-outcome-banner {
        margin-top: 0.65rem;
        padding: 0.75rem 1rem;
        border-radius: 12px;
        font-weight: 700;
        letter-spacing: 0.02em;
      }
      .encounter-outcome-victory {
        background: rgba(20, 83, 45, 0.92);
        color: #dcfce7;
        border: 1.5px solid #4ade80;
        box-shadow: 0 0 24px rgba(74, 222, 128, 0.28);
        animation: outcomeVictoryPulse 1.3s ease-in-out 2;
      }
      .encounter-outcome-defeat {
        background: rgba(127, 29, 29, 0.94);
        color: #fee2e2;
        border: 1.5px solid #f87171;
        box-shadow: 0 0 24px rgba(248, 113, 113, 0.3);
        animation: outcomeDefeatShake 0.55s ease-in-out 2;
      }
      @keyframes combatantDropDefeat {
        0% { transform: scale(1.06); filter: brightness(1.4); }
        50% { transform: translateY(5px) scale(0.95); filter: grayscale(0.7); }
        100% { transform: translateY(0) scale(1); filter: grayscale(1); }
      }
      @keyframes outcomeVictoryPulse {
        0%, 100% { transform: scale(1); }
        50% { transform: scale(1.02); }
      }
      @keyframes outcomeDefeatShake {
        0%, 100% { transform: translateX(0); }
        25% { transform: translateX(-7px); }
        75% { transform: translateX(7px); }
      }
      @keyframes spriteLunge {
        0% { transform: translateX(0) scale(1); }
        45% { transform: translateX(9px) scale(1.09); }
        100% { transform: translateX(0) scale(1); }
      }
      @keyframes spriteShot {
        0% { transform: translateX(0) scale(1); }
        40% { transform: translateX(12px) scaleX(1.08); }
        100% { transform: translateX(0) scale(1); }
      }
      @keyframes spriteSpellSurge {
        0% { transform: scale(1); filter: brightness(1); }
        50% { transform: scale(1.12); filter: brightness(1.45); }
        100% { transform: scale(1); filter: brightness(1); }
      }
      @keyframes spriteHit {
        0%, 100% { transform: translateX(0); filter: brightness(1); }
        25% { transform: translateX(-6px); filter: brightness(1.6) saturate(1.4); }
        75% { transform: translateX(6px); filter: brightness(1.3); }
      }
      @keyframes spriteCrit {
        0%, 100% { transform: scale(1) rotate(0deg); filter: brightness(1); }
        25% { transform: scale(1.18) rotate(-4deg); filter: brightness(1.8) saturate(1.6); }
        75% { transform: scale(1.14) rotate(4deg); filter: brightness(1.5); }
      }
      @keyframes spriteMiss {
        0%, 100% { transform: translateX(0); opacity: 1; }
        50% { transform: translateX(-8px); opacity: 0.65; }
      }
      .anim-lunge {
        animation: spriteLunge 0.38s ease-out;
      }
      .anim-ranged {
        animation: spriteShot 0.38s ease-out;
      }
      .anim-spell {
        animation: spriteSpellSurge 0.45s ease-out;
      }
      .anim-hit {
        animation: spriteHit 0.42s ease-out;
      }
      .anim-crit {
        animation: spriteCrit 0.52s ease-out;
      }
      .anim-miss {
        animation: spriteMiss 0.4s ease-out;
      }
      @media (prefers-reduced-motion: reduce) {
        .combatant-defeated-flash,
        .encounter-outcome-victory,
        .encounter-outcome-defeat,
        .anim-lunge,
        .anim-ranged,
        .anim-spell,
        .anim-hit,
        .anim-crit,
        .anim-miss {
          animation: none !important;
        }
      }
    `;
    document.head.appendChild(style);
  }

  function createSpriteAvatar(
    name: string | undefined,
    role: string | undefined,
    sizeClass: "sm" | "md" | "lg" = "md",
    combatantId?: string
  ): HTMLImageElement {
    const img = document.createElement("img");
    img.src = getCombatantSpriteUrl(name, role);
    img.alt = name ? `${name} portrait` : "Combatant portrait";
    img.loading = "lazy";
    img.className = [
      "combatant-sprite",
      sizeClass === "sm" ? "combatant-sprite-sm" : "",
      sizeClass === "lg" ? "combatant-sprite-lg" : "",
    ]
      .filter(Boolean)
      .join(" ");
    if (combatantId) {
      img.dataset.combatantId = combatantId;
    }
    return img;
  }

  function triggerTurnAnimations(params: {
    gameId: string;
    roundNumber: number;
    turnIndex: number;
    states: CombatantState[];
    latestEvents: string[];
    combatantsList: HTMLElement;
    selectedAction?: CombatantAction;
    status?: string;
    sessionController?: GameSessionController;
  }) {
    const {
      gameId,
      roundNumber,
      turnIndex,
      states,
      latestEvents,
      combatantsList,
      selectedAction,
      status,
      sessionController,
    } = params;
    if (!latestEvents || latestEvents.length === 0) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;

    const activeStates = getSelectedStatesOnly(states, sessionController);
    const animKey = `${gameId}:${roundNumber}:${turnIndex}:${status ?? ""}:${latestEvents.join("|")}`;
    if (animKey === lastAnimatedKey) return;
    lastAnimatedKey = animKey;

    const overallOutcome = resolveOverallOutcome(status, activeStates, sessionController);
    const cue = getActionVisualCue(
      selectedAction,
      latestEvents,
      undefined,
      undefined,
      overallOutcome,
      activeStates
    );
    const combined = latestEvents.join(" ").toLowerCase();
    const matchedIds = new Set<string>();
    const defeatedIds = new Set<string>();

    for (const c of activeStates) {
      const lowerName = c.name.toLowerCase();
      if (lowerName && combined.includes(lowerName)) {
        matchedIds.add(c.id);
      }
      if (!c.is_alive && lowerName && combined.includes(lowerName)) {
        defeatedIds.add(c.id);
      }
    }

    if (matchedIds.size === 0 && defeatedIds.size === 0) return;

    const actorClass =
      selectedAction?.kind === "spell"
        ? "anim-spell"
        : cue.styleClass.includes("fx-ranged")
          ? "anim-ranged"
          : "anim-lunge";

    const targetClass =
      cue.outcome === "defeat"
        ? "combatant-defeated-flash"
        : cue.outcome === "crit"
          ? "anim-crit"
          : cue.outcome === "miss"
            ? "anim-miss"
            : "anim-hit";

    const allAnimClasses = [
      "combatant-defeated-flash",
      "anim-lunge",
      "anim-ranged",
      "anim-spell",
      "anim-hit",
      "anim-crit",
      "anim-miss",
    ];

    const avatars = combatantsList.querySelectorAll<HTMLImageElement>("img[data-combatant-id]");
    let matchedCount = 0;

    avatars.forEach((img) => {
      const cid = img.dataset.combatantId;
      if (!cid) return;
      if (defeatedIds.has(cid)) {
        img.classList.remove(...allAnimClasses);
        requestAnimationFrame(() => {
          img.classList.add("combatant-defeated-flash");
        });
        window.setTimeout(() => {
          img.classList.remove("combatant-defeated-flash");
        }, 700);
        return;
      }
      if (!matchedIds.has(cid)) return;
      const animClass = matchedCount === 0 ? actorClass : targetClass;
      matchedCount += 1;

      img.classList.remove(...allAnimClasses);
      requestAnimationFrame(() => {
        img.classList.add(animClass);
      });
      window.setTimeout(() => {
        img.classList.remove(...allAnimClasses);
      }, 550);
    });
  }

  function clearOverallOutcomeEffect(anchorElement?: HTMLElement) {
    lastOutcomeKey = "";
    const existing = anchorElement?.parentElement?.querySelector("#encounter-outcome-banner");
    if (existing) {
      existing.remove();
    }
  }

  function triggerOverallOutcomeEffect(params: {
    gameId: string;
    status: string;
    states: CombatantState[];
    anchorElement: HTMLElement;
    sessionController?: GameSessionController;
  }): OverallOutcomeKind {
    const { gameId, status, states, anchorElement, sessionController } = params;
    const activeStates = getSelectedStatesOnly(states, sessionController);
    const outcome = resolveOverallOutcome(status, activeStates, sessionController);

    if (outcome === "NONE") {
      clearOverallOutcomeEffect(anchorElement);
      return "NONE";
    }

    const parent = anchorElement.parentElement;
    if (!parent) return outcome;

    let banner = parent.querySelector("#encounter-outcome-banner") as HTMLDivElement | null;
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "encounter-outcome-banner";
      banner.setAttribute("role", "status");
      anchorElement.insertAdjacentElement("afterend", banner);
    }

    banner.className =
      outcome === "VICTORY"
        ? "encounter-outcome-banner encounter-outcome-victory"
        : "encounter-outcome-banner encounter-outcome-defeat";
    banner.textContent =
      outcome === "VICTORY"
        ? "VICTORY! All enemies defeated — encounter won!"
        : "DEFEAT! Your party has been overwhelmed.";

    const outcomeKey = `${gameId}:${status}:${outcome}`;
    if (outcomeKey !== lastOutcomeKey) {
      lastOutcomeKey = outcomeKey;
    }

    return outcome;
  }

  function resetAnimationKey() {
    lastAnimatedKey = "";
    lastOutcomeKey = "";
  }

  return {
    createSpriteAvatar,
    triggerTurnAnimations,
    triggerOverallOutcomeEffect,
    clearOverallOutcomeEffect,
    resetAnimationKey,
  };
}

export function createAiChurnFloater(): AiFloaterController {
  const styleId = "ai-churn-floater-styles";
  if (!document.getElementById(styleId)) {
    const style = document.createElement("style");
    style.id = styleId;
    style.textContent = `
      .ai-churn-floater {
        position: fixed;
        left: 50%;
        top: 50%;
        transform: translate(-50%, -50%);
        z-index: 950;
        pointer-events: none;
        max-width: min(92vw, 540px);
      }
      .ai-churn-floater.is-hidden {
        display: none;
      }
      .ai-churn-inner {
        display: inline-flex;
        align-items: center;
        gap: 0.75rem;
        padding: 0.9rem 1.25rem;
        border-radius: 18px;
        background: rgba(15, 23, 42, 0.97);
        color: #f8fafc;
        border: 1.5px solid #38bdf8;
        box-shadow: 0 18px 42px rgba(2, 6, 23, 0.68);
        font-size: 0.95rem;
        font-weight: 600;
        animation: aiFloaterDrift 1.6s ease-in-out infinite;
      }
      .ai-churn-floater.fx-fire .ai-churn-inner {
        border-color: #fb923c;
        box-shadow: 0 18px 42px rgba(234, 88, 12, 0.4);
      }
      .ai-churn-floater.fx-frost .ai-churn-inner {
        border-color: #67e8f9;
        box-shadow: 0 18px 42px rgba(8, 145, 178, 0.4);
      }
      .ai-churn-floater.fx-poison .ai-churn-inner {
        border-color: #a3e635;
        box-shadow: 0 18px 42px rgba(77, 124, 15, 0.4);
      }
      .ai-churn-floater.fx-ranged .ai-churn-inner {
        border-color: #34d399;
      }
      .ai-churn-floater.fx-melee .ai-churn-inner,
      .ai-churn-floater.fx-blunt .ai-churn-inner {
        border-color: #fbbf24;
      }
      .ai-churn-floater.fx-outcome-crit .ai-churn-inner {
        border-color: #facc15;
        background: rgba(30, 20, 8, 0.98);
      }
      .ai-churn-floater.fx-outcome-miss .ai-churn-inner {
        border-color: #94a3b8;
        opacity: 0.95;
      }
      .ai-churn-floater.fx-outcome-victory .ai-churn-inner {
        border-color: #4ade80;
        background: rgba(13, 42, 26, 0.98);
        box-shadow: 0 18px 46px rgba(34, 197, 94, 0.35);
      }
      .ai-churn-floater.fx-outcome-defeat .ai-churn-inner {
        border-color: #f87171;
        background: rgba(52, 14, 18, 0.98);
        box-shadow: 0 18px 46px rgba(239, 68, 68, 0.35);
      }
      .ai-churn-icon {
        font-size: 0.78rem;
        font-weight: 700;
        letter-spacing: 0.06em;
        padding: 0.25rem 0.45rem;
        border-radius: 8px;
        background: rgba(56, 189, 248, 0.16);
        color: #7dd3fc;
        line-height: 1.2;
        flex-shrink: 0;
        animation: aiIconSpinPulse 1s ease-in-out infinite;
      }
      .ai-churn-meta {
        display: flex;
        flex-direction: column;
        gap: 0.2rem;
      }
      .ai-churn-title {
        font-size: 0.98rem;
        line-height: 1.25;
      }
      .ai-churn-sub {
        font-size: 0.78rem;
        font-weight: 500;
        color: #cbd5e1;
        line-height: 1.25;
      }
      @keyframes aiFloaterDrift {
        0%, 100% { transform: translateY(0px) translateX(0px); }
        25% { transform: translateY(-7px) translateX(-4px); }
        75% { transform: translateY(-4px) translateX(4px); }
      }
      @keyframes aiIconSpinPulse {
        0%, 100% { transform: scale(1) rotate(0deg); }
        50% { transform: scale(1.15) rotate(6deg); }
      }
      @media (prefers-reduced-motion: reduce) {
        .ai-churn-inner,
        .ai-churn-icon {
          animation: none !important;
        }
      }
    `;
    document.head.appendChild(style);
  }

  const el = document.createElement("div");
  el.id = "ai-churn-floater";
  el.className = "ai-churn-floater is-hidden";
  el.setAttribute("role", "status");
  el.setAttribute("aria-live", "polite");
  el.innerHTML = `
    <div class="ai-churn-inner">
      <span class="ai-churn-icon" aria-hidden="true"></span>
      <span class="ai-churn-meta">
        <span class="ai-churn-title"></span>
        <span class="ai-churn-sub">Old sage writing it out...</span>
      </span>
    </div>
  `;
  document.body.appendChild(el);

  const iconEl = el.querySelector(".ai-churn-icon") as HTMLSpanElement;
  const titleEl = el.querySelector(".ai-churn-title") as HTMLSpanElement;
  const subEl = el.querySelector(".ai-churn-sub") as HTMLSpanElement;

  let shownAt = 0;
  let hideTimer: number | undefined;
  let activeHideResolver: (() => void) | undefined;

  const allStyleClasses = [
    "fx-weapon",
    "fx-spell",
    "fx-ranged",
    "fx-melee",
    "fx-blunt",
    "fx-fire",
    "fx-frost",
    "fx-poison",
    "fx-outcome-crit",
    "fx-outcome-miss",
    "fx-outcome-hit",
    "fx-outcome-condition",
    "fx-outcome-defeat",
    "fx-outcome-victory",
    "fx-outcome-default",
  ];

  function clearPendingHide() {
    if (hideTimer !== undefined) {
      window.clearTimeout(hideTimer);
      hideTimer = undefined;
    }
    if (activeHideResolver) {
      const resolve = activeHideResolver;
      activeHideResolver = undefined;
      resolve();
    }
  }

  function showForAction(params: {
    actorName?: string;
    targetName?: string;
    action?: CombatantAction;
    events?: string[];
    states?: CombatantState[];
    customLabel?: string;
    overallOutcome?: OverallOutcomeKind;
  }) {
    clearPendingHide();

    const overall = params.overallOutcome ?? "NONE";
    const cue = getActionVisualCue(
      params.action,
      params.events,
      params.actorName,
      params.targetName,
      overall,
      params.states
    );
    el.classList.remove(...allStyleClasses);
    el.classList.add(...cue.styleClass.split(" ").filter(Boolean));

    iconEl.textContent = cue.icon;
    titleEl.textContent = params.customLabel || cue.badgeText;
    subEl.textContent = pickOldSageLine(overall);

    shownAt = Date.now();
    el.classList.remove("is-hidden");
  }

  function hideAfterMinDuration(minMs = 3000): Promise<void> {
    clearPendingHide();

    const elapsed = shownAt ? Date.now() - shownAt : minMs;
    const remaining = Math.max(0, minMs - elapsed);

    if (remaining === 0) {
      shownAt = 0;
      el.classList.add("is-hidden");
      return Promise.resolve();
    }

    subEl.textContent = "Old sage puts the pen down...";

    return new Promise((resolve) => {
      activeHideResolver = resolve;
      hideTimer = window.setTimeout(() => {
        hideTimer = undefined;
        activeHideResolver = undefined;
        shownAt = 0;
        el.classList.add("is-hidden");
        resolve();
      }, remaining);
    });
  }

  function hideImmediately() {
    clearPendingHide();
    shownAt = 0;
    el.classList.add("is-hidden");
  }

  return {
    showForAction,
    hideAfterMinDuration,
    hideImmediately,
  };
}