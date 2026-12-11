import {
  getGameSessionController,
  type GameSessionController,
} from "./gameSession";

const SPRITE_BY_NAME: Record<string, string> = {
  talia: "/sprites/combatants/talia.svg",
  orin: "/sprites/combatants/orin.svg",
  "cinder brute": "/sprites/combatants/cinder-brute.svg",
  kael: "/sprites/combatants/kael.svg",
  "goblin scout a": "/sprites/combatants/goblin-scout-a.svg",
  "goblin scout b": "/sprites/combatants/goblin-scout-b.svg",
  rowan: "/sprites/combatants/rowan.svg",
  sora: "/sprites/combatants/sora.svg",
  "dock cutthroat": "/sprites/combatants/dock-cutthroat.svg",
  "tide hulker": "/sprites/combatants/tide-hulker.svg",
  bram: "/sprites/combatants/bram.svg",
  lyra: "/sprites/combatants/lyra.svg",
  "bog lurker": "/sprites/combatants/bog-lurker.svg",
  "spore viper": "/sprites/combatants/spore-viper.svg",
  "moss-clad sentinel": "/sprites/combatants/moss-clad-sentinel.svg",
};

const CHARACTER_LORE_BY_NAME: Record<string, string> = {
  talia:
    "Talia spots footprints and tripwires before anyone else even notices them. Calm, sharp-eyed, and quick on her feet, she likes solving tricky paths quietly and helping teammates stay out of danger.",
  orin:
    "Orin is full of bright sparks and big enthusiasm, sometimes firing off hot embers before thinking twice. Loyal to his friends and eager to jump into the action, he brings lively energy whenever things get tense.",
  kael:
    "Kael stands steady at the front of the group, ready to block hits and keep everyone safe. He is brave, dependable, and straightforward—the kind of teammate you always want between you and trouble.",
  rowan:
    "Rowan grew up around busy docks and choppy water, so slippery boards and sudden surprises never faze him. Practical and tough-minded, he keeps his cool and backs up his allies without fuss.",
  sora:
    "Sora treats magic like a puzzle box waiting to be unlocked. Curious and clever, she loves experimenting with crackling sparks and clever tricks to outsmart tough foes.",
  bram:
    "Bram looks sturdy as a stone wall and has a warm, steady heart to match. He prefers solid plans, strong armor, and looking out for smaller or faster teammates who need breathing room.",
  lyra:
    "Lyra is thoughtful, observant, and fascinated by ancient ruins and elemental magic. Whether she is sending a burst of flame or a chill of frost, she likes reading the room before making her move.",
};

function isMonsterOrNpcRole(role?: string): boolean {
  const normalized = (role ?? "player").trim().toLowerCase();
  return normalized === "monster" || normalized === "npc" || normalized === "enemy";
}

export function getCombatantSpriteUrl(name?: string, role?: string): string {
  const key = (name ?? "").trim().toLowerCase();
  if (key && SPRITE_BY_NAME[key]) {
    return SPRITE_BY_NAME[key];
  }
  return isMonsterOrNpcRole(role)
    ? "/sprites/combatants/cinder-brute.svg"
    : "/sprites/combatants/kael.svg";
}

export function getSelectedCombatantSpriteUrl(
  combatant: { id: string; name?: string; role?: string; owner_user_id?: string | null },
  sessionController: GameSessionController = getGameSessionController()
): string | null {
  if (!sessionController.isCombatantSelected(combatant)) {
    return null;
  }
  return getCombatantSpriteUrl(combatant.name, combatant.role);
}

export function getCharacterLoreBlurb(name?: string, role?: string): string {
  const key = (name ?? "").trim().toLowerCase();
  if (key && CHARACTER_LORE_BY_NAME[key]) {
    return CHARACTER_LORE_BY_NAME[key];
  }
  if (isMonsterOrNpcRole(role)) {
    return "A tough encounter foe—watch its attacks, armor, and special effects carefully when choosing your next move.";
  }
  return "A brave adventurer ready to team up, take smart turns, and help clear the encounter.";
}