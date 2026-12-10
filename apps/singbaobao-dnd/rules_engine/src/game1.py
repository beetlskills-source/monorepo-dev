import random
from rules_engine.src.starter import RollMode, Ability, DamageType, RollResult
from rules_engine.src.starter import PlayerCharacter, Monster
from rules_engine.src.starter import PoisonedCondition, DodgingCondition, BurningCondition
from rules_engine.src.starter import AttackAction, WeaponAttack, SpellAttack
from rules_engine.src.starter import CombatEncounter

def play_rpg() -> None:
    print("=== Mini D&D Encounter: Ruined Watchtower ===\n")
    random.seed(42)  # Deterministic seed for reproducible output; remove for true randomness

    fighter = PlayerCharacter(
        name="Aldric",
        character_class="Fighter",
        level=3,
        max_hp=28,
        base_ac=16,
        ability_scores={
            Ability.STR: 16,
            Ability.DEX: 12,
            Ability.CON: 14,
            Ability.INT: 10,
            Ability.WIS: 12,
            Ability.CHA: 10,
        },
        proficient_abilities={Ability.STR, Ability.CON},
    )

    wizard = PlayerCharacter(
        name="Lyra",
        character_class="Wizard",
        level=3,
        max_hp=18,
        base_ac=12,
        ability_scores={
            Ability.STR: 8,
            Ability.DEX: 14,
            Ability.CON: 12,
            Ability.INT: 17,
            Ability.WIS: 13,
            Ability.CHA: 10,
        },
        proficient_abilities={Ability.INT, Ability.WIS},
    )

    goblin = Monster(
        name="Goblin Raider",
        max_hp=12,
        base_ac=14,
        ability_scores={
            Ability.STR: 8,
            Ability.DEX: 14,
            Ability.CON: 10,
            Ability.INT: 10,
            Ability.WIS: 8,
            Ability.CHA: 8,
        },
        resistances={DamageType.POISON},
    )

    actions: dict[str, list[AttackAction]] = {
        "Aldric": [
            WeaponAttack("Longsword", Ability.STR, (1, 8), DamageType.SLASHING),
            WeaponAttack("Dagger", Ability.DEX, (1, 4), DamageType.PIERCING),
            WeaponAttack("Greatsword", Ability.STR, (2, 6), DamageType.SLASHING)            
        ],
        "Lyra": [
            SpellAttack("Fire Bolt", Ability.INT, (1, 10), DamageType.FIRE),
            SpellAttack("Venom Bolt", Ability.INT, (1, 8), DamageType.POISON, applies_condition=PoisonedCondition(duration_rounds=2)),
            SpellAttack("Cinder Ray", Ability.INT, (2, 6), DamageType.FIRE, applies_condition=BurningCondition(damage_dice=(1, 4), duration_rounds=2),
            ),            
        ],
        "Goblin Raider": [
            WeaponAttack("Shortbow", Ability.DEX, (1, 6), DamageType.PIERCING),
            WeaponAttack("Rusty Dagger", Ability.DEX, (1, 4), DamageType.PIERCING),
            WeaponAttack("Poisoned Shiv", Ability.DEX, (1, 4), DamageType.PIERCING, applies_condition=PoisonedCondition(duration_rounds=2)),            
        ],        
    }

    encounter = CombatEncounter(combatants=[fighter, wizard, goblin], action_map=actions)
    outcome = encounter.run(max_rounds=6)
    print(f"\n=== RESULT: {outcome} ===")

if __name__ == "__main__":
    play_rpg()

