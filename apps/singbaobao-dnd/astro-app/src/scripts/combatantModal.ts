import { getCharacterLoreBlurb, getCombatantSpriteUrl } from "./combatantSprites";
import {
  getGameSessionController,
  type GameSessionController,
} from "./gameSession";
import { rollDie } from "./dice";
import type { CombatantSpec } from "./apis/turn";

export interface CharacterModalController {
  open: (spec: CombatantSpec | undefined) => void;
  close: () => void;
  attachClaimTrigger: (
    img: HTMLImageElement,
    getSpec: () => CombatantSpec | undefined
  ) => () => void;
}

export function formatCharacterStatsLine(spec: CombatantSpec | undefined): string {
  if (!spec) {
    return "STR — | DEX — | CON — | INT — | WIS — | CHA — | Max HP — | AC — | Speed — | Init —";
  }
  const scores = spec.ability_scores ?? {};
  const str = scores.STR ?? 10;
  const dex = scores.DEX ?? 10;
  const con = scores.CON ?? 10;
  const int = scores.INT ?? 10;
  const wis = scores.WIS ?? 10;
  const cha = scores.CHA ?? 10;
  const speed = typeof spec.speed === "number" ? spec.speed : 30;
  const init = typeof spec.initiative === "number" ? spec.initiative : 0;
  return `STR ${str} | DEX ${dex} | CON ${con} | INT ${int} | WIS ${wis} | CHA ${cha} | Max HP ${spec.max_hp} | AC ${spec.base_ac} | Speed ${speed} ft | Init ${init}`;
}

function isMonsterOrNpc(role: string | undefined): boolean {
  const normalized = (role ?? "player").trim().toLowerCase();
  return normalized === "monster" || normalized === "npc";
}

function buildCharacterDescription(spec: CombatantSpec): string {
  const lore = getCharacterLoreBlurb(spec.name, spec.role);
  const classOrRole = spec.character_class
    ? `Level ${spec.level ?? 1} ${spec.character_class}`
    : isMonsterOrNpc(spec.role)
      ? "Encounter Monster"
      : "Adventurer";

  const actionSummaries = (spec.actions ?? []).map((act) => {
    const diceText = act.damage_dice ? `${act.damage_dice[0]}d${act.damage_dice[1]}` : "special";
    const typeText = act.damage_type ? ` ${act.damage_type.toLowerCase()}` : "";
    const condText = act.applies_condition
      ? ` (can apply ${act.applies_condition.type} for ${act.applies_condition.duration_rounds} rounds)`
      : "";
    return `${act.name} (${act.ability}, ${diceText}${typeText}${condText})`;
  });

  const resistText =
    spec.resistances && spec.resistances.length > 0
      ? ` Resists ${spec.resistances.join(", ").toLowerCase()}.`
      : "";

  const actionsLine =
    actionSummaries.length > 0
      ? `Known moves: ${actionSummaries.join("; ")}.`
      : "No special combat actions listed.";

  return `${lore} (${spec.name} is a ${classOrRole} with ${spec.max_hp} max HP and ${spec.base_ac} Armor Class.${resistText} ${actionsLine})`;
}

export function createCharacterDetailModal(
  sessionController: GameSessionController = getGameSessionController()
): CharacterModalController {
  const styleId = "character-detail-modal-styles";
  if (!document.getElementById(styleId)) {
    const style = document.createElement("style");
    style.id = styleId;
    style.textContent = `
      .combatant-sprite-clickable {
        cursor: pointer;
        border: 1px solid transparent;
      }
      .combatant-sprite-clickable:hover,
      .combatant-sprite-clickable:focus-visible {
        transform: scale(1.06);
        border-color: #60a5fa;
        outline: none;
      }
      .char-modal-backdrop {
        position: fixed;
        inset: 0;
        background: rgba(2, 6, 23, 0.72);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 1rem;
        z-index: 1000;
      }
      .char-modal-backdrop.is-hidden {
        display: none;
      }
      .char-modal-card {
        position: relative;
        width: min(460px, 100%);
        background: #0f172a;
        color: #f8fafc;
        border: 1px solid #334155;
        border-radius: 14px;
        padding: 1.25rem;
        box-shadow: 0 20px 50px rgba(0, 0, 0, 0.55);
      }
      .char-modal-close {
        position: absolute;
        top: 0.75rem;
        right: 0.75rem;
        background: #1e293b;
        color: #f8fafc;
        border: 1px solid #475569;
        border-radius: 8px;
        width: 2rem;
        height: 2rem;
        font-size: 1.1rem;
        line-height: 1;
        cursor: pointer;
      }
      .char-modal-header {
        display: flex;
        align-items: center;
        gap: 1rem;
        margin-bottom: 0.9rem;
        padding-right: 2rem;
      }
      .char-modal-portrait {
        width: 72px;
        height: 84px;
        object-fit: cover;
        border-radius: 10px;
        border: 1px solid #475569;
        flex-shrink: 0;
      }
      .char-modal-title {
        margin: 0;
        font-size: 1.2rem;
      }
      .char-modal-subtitle {
        margin: 0.2rem 0 0;
        color: #94a3b8;
        font-size: 0.9rem;
      }
      .char-modal-desc {
        margin: 0 0 0.9rem;
        line-height: 1.5;
        font-size: 0.95rem;
        color: #e2e8f0;
      }
      .char-modal-stats {
        font-size: 0.85rem;
        color: #cbd5e1;
        background: #1e293b;
        border-radius: 8px;
        padding: 0.65rem 0.75rem;
      }
    `;
    document.head.appendChild(style);
  }

  const backdrop = document.createElement("div");
  backdrop.id = "character-detail-modal";
  backdrop.className = "char-modal-backdrop is-hidden";
  backdrop.setAttribute("role", "dialog");
  backdrop.setAttribute("aria-modal", "true");
  backdrop.setAttribute("aria-labelledby", "char-modal-title");

  backdrop.innerHTML = `
    <div class="char-modal-card">
      <button type="button" class="char-modal-close" aria-label="Close character details">&times;</button>
      <div class="char-modal-header">
        <img class="char-modal-portrait" alt="" />
        <div>
          <h3 id="char-modal-title" class="char-modal-title"></h3>
          <p class="char-modal-subtitle"></p>
        </div>
      </div>
      <p class="char-modal-desc"></p>
      <div class="char-modal-stats"></div>
    </div>
  `;

  const closeBtn = backdrop.querySelector(".char-modal-close") as HTMLButtonElement;
  const portraitEl = backdrop.querySelector(".char-modal-portrait") as HTMLImageElement;
  const titleEl = backdrop.querySelector(".char-modal-title") as HTMLHeadingElement;
  const subtitleEl = backdrop.querySelector(".char-modal-subtitle") as HTMLParagraphElement;
  const descEl = backdrop.querySelector(".char-modal-desc") as HTMLParagraphElement;
  const statsEl = backdrop.querySelector(".char-modal-stats") as HTMLDivElement;

  let activeModalSpecId: string | null = null;

  const close = () => {
    activeModalSpecId = null;
    backdrop.classList.add("is-hidden");
  };

  const open = (spec: CombatantSpec | undefined) => {
    if (!spec) return;
    if (
      sessionController.getSnapshot().hasSession &&
      !sessionController.isCombatantSelected(spec)
    ) {
      close();
      return;
    }

    activeModalSpecId = spec.id;
    portraitEl.src = getCombatantSpriteUrl(spec.name, spec.role);
    portraitEl.alt = `${spec.name} portrait`;
    titleEl.textContent = spec.name;
    subtitleEl.textContent = [
      spec.character_class ?? (isMonsterOrNpc(spec.role) ? "Monster" : "Player"),
      spec.level ? `Level ${spec.level}` : null,
      `HP ${spec.current_hp ?? spec.max_hp}/${spec.max_hp}`,
      `AC ${spec.base_ac}`,
    ]
      .filter(Boolean)
      .join(" • ");
    descEl.textContent = buildCharacterDescription(spec);
    statsEl.textContent = formatCharacterStatsLine(spec);
    backdrop.classList.remove("is-hidden");
    closeBtn.focus();
  };

  window.addEventListener("rpg:roster-updated", () => {
    if (!activeModalSpecId || backdrop.classList.contains("is-hidden")) return;
    if (
      sessionController.getSnapshot().hasSession &&
      !sessionController.isCombatantSelected({ id: activeModalSpecId })
    ) {
      close();
    }
  });

  closeBtn.addEventListener("click", close);
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !backdrop.classList.contains("is-hidden")) {
      close();
    }
  });

  document.body.appendChild(backdrop);

  function attachClaimTrigger(
    img: HTMLImageElement,
    getSpec: () => CombatantSpec | undefined
  ): () => void {
    img.classList.add("combatant-sprite-clickable");
    img.tabIndex = 0;
    img.setAttribute("role", "button");

    const syncLabel = () => {
      const name = getSpec()?.name || "character";
      img.title = `View details for ${name}`;
      img.setAttribute("aria-label", `View details for ${name}`);
    };
    syncLabel();

    img.addEventListener("click", () => {
      open(getSpec());
    });
    img.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        open(getSpec());
      }
    });

    return syncLabel;
  }

  return { open, close, attachClaimTrigger };
}

export interface InitiativeRollResult {
  name: string;
  spriteUrl: string;
  d20: number;
  dexMod: number;
  total: number;
  slotIndex: number;
  totalCount: number;
}

export interface InitiativeRollModalController {
  show: (result: InitiativeRollResult) => void;
  close: () => void;
}

/**
 * Animated `1d20 + DEX` initiative result modal shown briefly when a character
 * is added to the roster, illustrating the roll and where it slots into the
 * current initiative order.
 */
export function createInitiativeRollModal(): InitiativeRollModalController {
  const styleId = "initiative-roll-modal-styles";
  if (!document.getElementById(styleId)) {
    const style = document.createElement("style");
    style.id = styleId;
    style.textContent = `
      .init-roll-backdrop {
        position: fixed;
        inset: 0;
        background: rgba(2, 6, 23, 0.72);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 1rem;
        z-index: 1100;
      }
      .init-roll-backdrop.is-hidden {
        display: none;
      }
      .init-roll-card {
        position: relative;
        width: min(360px, 100%);
        background: #0f172a;
        color: #f8fafc;
        border: 1px solid #334155;
        border-radius: 16px;
        padding: 1.4rem 1.5rem 1.2rem;
        text-align: center;
        box-shadow: 0 20px 50px rgba(0, 0, 0, 0.55);
      }
      .init-roll-card.is-rolling {
        border-color: #38bdf8;
        box-shadow: 0 0 32px rgba(56, 189, 248, 0.4);
      }
      .init-roll-heading {
        font-size: 0.8rem;
        font-weight: 700;
        letter-spacing: 0.08em;
        text-transform: uppercase;
        color: #94a3b8;
        margin: 0 0 0.5rem;
      }
      .init-roll-portrait {
        width: 64px;
        height: 74px;
        object-fit: cover;
        border-radius: 10px;
        border: 1px solid #475569;
        margin-bottom: 0.5rem;
      }
      .init-roll-name {
        margin: 0 0 0.75rem;
        font-size: 1.15rem;
        font-weight: 700;
      }
      .init-roll-die {
        font-size: 2.9rem;
        font-weight: 800;
        line-height: 1;
        color: #38bdf8;
        min-height: 3rem;
        animation: initRollPop 0.5s ease-out;
      }
      .init-roll-calc {
        margin: 0.65rem 0 0.25rem;
        font-size: 1rem;
        font-weight: 600;
        color: #e2e8f0;
      }
      .init-roll-order {
        margin: 0.35rem 0 0;
        font-size: 0.9rem;
        color: #a5b4fc;
      }
      .init-roll-dismiss {
        margin-top: 0.6rem;
        font-size: 0.72rem;
        color: #64748b;
      }
      @keyframes initRollPop {
        0% { transform: scale(0.6); opacity: 0.3; }
        100% { transform: scale(1); opacity: 1; }
      }
    `;
    document.head.appendChild(style);
  }

  const backdrop = document.createElement("div");
  backdrop.id = "initiative-roll-modal";
  backdrop.className = "init-roll-backdrop is-hidden";
  backdrop.setAttribute("role", "dialog");
  backdrop.setAttribute("aria-modal", "true");
  backdrop.setAttribute("aria-label", "Initiative roll");
  backdrop.innerHTML = `
    <div class="init-roll-card">
      <p class="init-roll-heading">Initiative Roll</p>
      <img class="init-roll-portrait" alt="" />
      <p class="init-roll-name"></p>
      <div class="init-roll-die" aria-live="polite">–</div>
      <p class="init-roll-calc"></p>
      <p class="init-roll-order"></p>
      <p class="init-roll-dismiss">Click anywhere to dismiss</p>
    </div>
  `;
  const card = backdrop.querySelector(".init-roll-card") as HTMLElement;
  const portraitEl = backdrop.querySelector(".init-roll-portrait") as HTMLImageElement;
  const nameEl = backdrop.querySelector(".init-roll-name") as HTMLParagraphElement;
  const dieEl = backdrop.querySelector(".init-roll-die") as HTMLDivElement;
  const calcEl = backdrop.querySelector(".init-roll-calc") as HTMLParagraphElement;
  const orderEl = backdrop.querySelector(".init-roll-order") as HTMLParagraphElement;

  let rollTimer: number | null = null;

  const clearTimers = () => {
    if (rollTimer !== null) {
      window.clearInterval(rollTimer);
      rollTimer = null;
    }
  };

  const close = () => {
    clearTimers();
    backdrop.classList.add("is-hidden");
  };

  const show = (result: InitiativeRollResult) => {
    clearTimers();
    backdrop.classList.remove("is-hidden");
    card.classList.add("is-rolling");
    portraitEl.src = result.spriteUrl;
    portraitEl.alt = `${result.name} portrait`;
    nameEl.textContent = result.name;
    dieEl.textContent = "–";
    calcEl.textContent = "";
    orderEl.textContent = "";

    // Animate the d20 tumbling before landing on the rolled value.
    let ticks = 0;
    rollTimer = window.setInterval(() => {
      dieEl.textContent = String(rollDie(20));
      ticks += 1;
      if (ticks >= 9) {
        if (rollTimer !== null) {
          window.clearInterval(rollTimer);
          rollTimer = null;
        }
        dieEl.textContent = String(result.d20);
        card.classList.remove("is-rolling");
        const modText = result.dexMod >= 0 ? `+${result.dexMod}` : `${result.dexMod}`;
        calcEl.textContent = `1d20 (${result.d20}) + DEX (${modText}) = Init ${result.total}`;
        orderEl.textContent =
          result.totalCount > 1
            ? `Slots into initiative order at position ${result.slotIndex} of ${result.totalCount}.`
            : "First into the initiative order.";
      }
    }, 80);

    // No auto-dismiss timer: the modal stays until the user clicks to dismiss.
  };

  backdrop.addEventListener("click", close);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !backdrop.classList.contains("is-hidden")) close();
  });
  document.body.appendChild(backdrop);

  return { show, close };
}