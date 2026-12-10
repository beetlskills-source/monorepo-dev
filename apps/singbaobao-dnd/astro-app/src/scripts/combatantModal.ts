import { getCharacterLoreBlurb, getCombatantSpriteUrl } from "./combatantSprites";
import {
  getGameSessionController,
  type GameSessionController,
} from "./gameSession";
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
    return "STR — | DEX — | CON — | INT — | WIS — | CHA — | Max HP — | AC —";
  }
  const scores = spec.ability_scores ?? {};
  const str = scores.STR ?? 10;
  const dex = scores.DEX ?? 10;
  const con = scores.CON ?? 10;
  const int = scores.INT ?? 10;
  const wis = scores.WIS ?? 10;
  const cha = scores.CHA ?? 10;
  return `STR ${str} | DEX ${dex} | CON ${con} | INT ${int} | WIS ${wis} | CHA ${cha} | Max HP ${spec.max_hp} | AC ${spec.base_ac}`;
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