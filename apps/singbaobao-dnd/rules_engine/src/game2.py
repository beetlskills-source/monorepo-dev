import random
from rules_engine.src.starter import RollMode, Ability, DamageType, RollResult
from rules_engine.src.starter import Creature, PlayerCharacter, Monster, Object
from rules_engine.src.starter import PoisonedCondition, DodgingCondition, BurningCondition
from rules_engine.src.starter import AttackAction, WeaponAttack, SpellAttack
from rules_engine.src.starter import CombatEncounter

def play_rpg() -> None:
    print("=== Mini D&D Encounter: Ruined Watchtower ===\n")

    hero = PlayerCharacter(
        name="Aria (Ranger)",
        character_class="Wizard",
        level=3,
        max_hp=26,
        base_ac=14,
        ability_scores={
            Ability.STR: 12,
            Ability.DEX: 16,
            Ability.CON: 14,
            Ability.INT: 10,
            Ability.WIS: 14,
            Ability.CHA: 12,
        },
        proficient_abilities={Ability.STR, Ability.CON},
    )

    goblin = Monster(
        name="Snag (Goblin Pyromancer)",
        max_hp=18,
        base_ac=13,
        ability_scores={
            Ability.STR: 8,
            Ability.DEX: 14,
            Ability.CON: 12,
            Ability.INT: 14,
            Ability.WIS: 10,
            Ability.CHA: 10,
        },
        resistances={DamageType.POISON},
    )

    barrel = Object("Explosive Oil Barrel", hp=7, ac=10)

    longbow = WeaponAttack("Longbow", Ability.DEX, (1, 8), DamageType.PIERCING)
    shortsword = WeaponAttack("Shortsword", Ability.DEX, (1, 6), DamageType.PIERCING)
    fire_bolt = SpellAttack("Cinder Bolt", Ability.INT, (1, 6), DamageType.FIRE,
        applies_condition=BurningCondition(damage_dice=(1, 4), duration_rounds=2))
    
    poison_dagger = WeaponAttack("Venom Fang", Ability.DEX, (1, 4), DamageType.PIERCING)

    actions: dict[str, list[AttackAction]] = {
        "Aria (Ranger)": [
            WeaponAttack("Longbow", Ability.DEX, (1, 8), DamageType.PIERCING),
            WeaponAttack("Dagger", Ability.DEX, (1, 4), DamageType.PIERCING),
            SpellAttack("Cinder Bolt", Ability.INT, (1, 6), DamageType.FIRE,
                applies_condition=BurningCondition(damage_dice=(1, 4), duration_rounds=2)),
        ],
        "Snag (Goblin Pyromancer)": [
            WeaponAttack("Shortsword", Ability.DEX, (1, 6), DamageType.PIERCING),
            WeaponAttack("Venom Fang", Ability.DEX, (1, 4), DamageType.PIERCING),
        ],
    }

    combatants = [hero, goblin]

    encounter = CombatEncounter(combatants=combatants, action_map=actions)
    outcome = encounter.run(max_rounds=10)
    print(f"\n=== RESULT: {outcome} ===")

if __name__ == "__main__":
    play_rpg()