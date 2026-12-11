import secrets
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from enum import Enum
from typing import Protocol, runtime_checkable


def _roll_face(sides: int) -> int:
    """Return an unbiased integer in [1, sides] using cryptographic randomness.

    `secrets.randbelow` draws from the OS CSPRNG and rejects out-of-range values
    internally, so every face is equally likely and the sequence is not
    predictable from earlier rolls.
    """
    safe_sides = max(1, int(sides))
    return secrets.randbelow(safe_sides) + 1


# ==============================================================================
# 1. Core Domain Enums & Data Structures
# ==============================================================================

class RollMode(Enum):
    NORMAL = "NORMAL"
    ADVANTAGE = "ADVANTAGE"
    DISADVANTAGE = "DISADVANTAGE"


class Ability(Enum):
    STR = "STR"
    DEX = "DEX"
    CON = "CON"
    INT = "INT"
    WIS = "WIS"
    CHA = "CHA"


class DamageType(Enum):
    SLASHING = "SLASHING"
    PIERCING = "PIERCING"
    FIRE = "FIRE"
    POISON = "POISON"
    COLD = "COLD"
    BLUDGEONING = "BLUDGEONING"


@dataclass
class RollResult:
    total: int
    d20_rolls: list[int]
    modifier: int
    mode: RollMode
    is_crit: bool = False
    is_fumble: bool = False


@dataclass
class StepOutcome:
    events: list[str] = field(default_factory=list)
    acted: bool = False
    hit: bool = False
    damage_dealt: int = 0
    target_defeated: bool = False
    round_number: int = 0
    max_rounds: int = 10
    status: str = "IN_PROGRESS"  # "IN_PROGRESS" | "VICTORY" | "DEFEAT" | "MAX_ROUNDS"


# ==============================================================================
# 2. Dice Engine (Stateless Utility Service)
# ==============================================================================

class DiceRoller:
    @staticmethod
    def roll_dice(
        sides: int,
        count: int = 1,
        modifier: int = 0,
        events: list[str] | None = None,
    ) -> int:
        rolls = [_roll_face(sides) for _ in range(count)]
        result = sum(rolls) + modifier
        if events is not None:
            events.append(f"[Dice] {count}d{sides} + {modifier} -> total={result}")
        return result

    @staticmethod
    def roll_d20(
        modifier: int = 0,
        mode: RollMode = RollMode.NORMAL,
        events: list[str] | None = None,
    ) -> RollResult:
        if mode == RollMode.NORMAL:
            raw = [_roll_face(20)]
            chosen = raw[0]
        elif mode == RollMode.ADVANTAGE:
            raw = [_roll_face(20), _roll_face(20)]
            chosen = max(raw)
        elif mode == RollMode.DISADVANTAGE:
            raw = [_roll_face(20), _roll_face(20)]
            chosen = min(raw)
        else:
            raise ValueError(f"Unsupported RollMode: {mode}")

        total = chosen + modifier
        if events is not None:
            events.append(
                f"[Dice] d20={raw} mod={modifier:+d} -> total={total} ({mode.name})"
            )

        return RollResult(
            total=total,
            d20_rolls=raw,
            modifier=modifier,
            mode=mode,
            is_crit=(chosen == 20),
            is_fumble=(chosen == 1),
        )


# ==============================================================================
# 3. Conditions (Decorator / Pipeline Hook Pattern)
# ==============================================================================

class Condition(ABC):
    def __init__(self, name: str, duration_rounds: int | None = None):
        self.name = name
        self.duration_rounds = duration_rounds

    def clone(self) -> "Condition":
        return type(self)(duration_rounds=self.duration_rounds)

    def modify_outgoing_attack_mode(
        self, current_mode: RollMode, target: "IDamageable"
    ) -> RollMode:
        return current_mode

    def modify_incoming_attack_mode(
        self, current_mode: RollMode, attacker: "Creature"
    ) -> RollMode:
        return current_mode

    def on_turn_start(self, owner: "Creature", events: list[str] | None = None) -> None:
        pass

    def on_turn_end(self, owner: "Creature", events: list[str] | None = None) -> bool:
        """Returns True if the condition should remain active, False if expired."""
        if self.duration_rounds is None:
            return True
        self.duration_rounds -= 1
        return self.duration_rounds > 0


class PoisonedCondition(Condition):
    def __init__(self, duration_rounds: int | None = 3):
        super().__init__("Poisoned", duration_rounds)

    def modify_outgoing_attack_mode(
        self, current_mode: RollMode, target: "IDamageable"
    ) -> RollMode:
        if current_mode == RollMode.ADVANTAGE:
            return RollMode.NORMAL
        return RollMode.DISADVANTAGE


class BurningCondition(Condition):
    def __init__(
        self, damage_dice: tuple[int, int] = (1, 6), duration_rounds: int = 2
    ):
        super().__init__("Burning", duration_rounds)
        self.damage_dice: tuple[int, int] = (damage_dice[0], damage_dice[1])
        self.count, self.sides = self.damage_dice

    def clone(self) -> "BurningCondition":
        return BurningCondition(
            damage_dice=self.damage_dice,
            duration_rounds=self.duration_rounds if self.duration_rounds is not None else 2,
        )

    def on_turn_start(self, owner: "Creature", events: list[str] | None = None) -> None:
        dmg = DiceRoller.roll_dice(self.sides, self.count, events=events)
        if events is not None:
            events.append(
                f"[Condition: {self.name}] {owner.name} takes {dmg} {DamageType.FIRE.value} damage!"
            )
        owner.take_damage(dmg, DamageType.FIRE, events=events)


class DodgingCondition(Condition):
    def __init__(self, duration_rounds: int = 1):
        super().__init__("Dodging", duration_rounds)

    def modify_incoming_attack_mode(
        self, current_mode: RollMode, attacker: "Creature"
    ) -> RollMode:
        if current_mode == RollMode.ADVANTAGE:
            return RollMode.NORMAL
        return RollMode.DISADVANTAGE


# ==============================================================================
# 4. Interfaces & Base Entities
# ==============================================================================

@runtime_checkable
class IDamageable(Protocol):
    name: str
    armor_class: int

    @property
    def is_alive(self) -> bool: ...

    def take_damage(
        self, amount: int, damage_type: DamageType, events: list[str] | None = None
    ) -> int: ...


class Entity:
    def __init__(self, entity_id: str, name: str, position: tuple[int, int] = (0, 0)):
        self.id = entity_id
        self.name = name
        self.position = position


class Creature(Entity):
    def __init__(
        self,
        entity_id: str,
        name: str,
        max_hp: int,
        base_ac: int,
        ability_scores: dict[Ability, int],
        proficiency_bonus: int = 2,
        speed: int = 30,
        resistances: set[DamageType] | None = None,
        position: tuple[int, int] = (0, 0),
    ):
        super().__init__(entity_id, name, position)
        self._max_hp = max_hp
        self._current_hp = max_hp
        self._base_ac = base_ac
        self._ability_scores = dict(ability_scores)
        self._proficiency_bonus = proficiency_bonus
        self._speed = speed
        self._resistances: set[DamageType] = set(resistances or ())
        self._conditions: list[Condition] = []
        self.initiative: int = 0

    @property
    def current_hp(self) -> int:
        return self._current_hp

    @property
    def max_hp(self) -> int:
        return self._max_hp

    @property
    def armor_class(self) -> int:
        return self._base_ac

    @property
    def is_alive(self) -> bool:
        return self._current_hp > 0

    @property
    def conditions(self) -> list[Condition]:
        return list(self._conditions)

    def ability_modifier(self, ability: Ability) -> int:
        score = self._ability_scores.get(ability, 10)
        return (score - 10) // 2

    def add_condition(self, condition: Condition, events: list[str] | None = None) -> None:
        self._conditions.append(condition)
        if events is not None:
            events.append(f"{self.name} gains condition [{condition.name}].")

    def roll_initiative(self, events: list[str] | None = None) -> int:
        dex_mod = self.ability_modifier(Ability.DEX)
        res = DiceRoller.roll_d20(modifier=dex_mod, events=events)
        self.initiative = res.total
        if events is not None:
            events.append(
                f"{self.name} initiative: {self.initiative} (DEX mod {dex_mod:+d})"
            )
        return self.initiative

    def resolve_outgoing_attack_mode(self, target: IDamageable) -> RollMode:
        modes: list[RollMode] = []

        for cond in self._conditions:
            modes.append(cond.modify_outgoing_attack_mode(RollMode.NORMAL, target))

        if isinstance(target, Creature):
            for cond in target.conditions:
                modes.append(cond.modify_incoming_attack_mode(RollMode.NORMAL, self))

        has_adv = RollMode.ADVANTAGE in modes
        has_disadv = RollMode.DISADVANTAGE in modes

        if has_adv and has_disadv:
            return RollMode.NORMAL
        if has_adv:
            return RollMode.ADVANTAGE
        if has_disadv:
            return RollMode.DISADVANTAGE
        return RollMode.NORMAL

    def take_damage(
        self, amount: int, damage_type: DamageType, events: list[str] | None = None
    ) -> int:
        if amount <= 0 or not self.is_alive:
            return 0
        final_amount = amount // 2 if damage_type in self._resistances else amount
        prev_hp = self._current_hp
        self._current_hp = max(0, self._current_hp - final_amount)
        actual_lost = prev_hp - self._current_hp
        if events is not None:
            res_tag = " (resisted)" if damage_type in self._resistances else ""
            events.append(
                f"{self.name} takes {actual_lost} {damage_type.value} damage{res_tag} "
                f"(HP: {self._current_hp}/{self._max_hp})."
            )
        return actual_lost

    def heal(self, amount: int, events: list[str] | None = None) -> int:
        if amount <= 0 or not self.is_alive:
            return 0
        prev_hp = self._current_hp
        self._current_hp = min(self._max_hp, self._current_hp + amount)
        restored = self._current_hp - prev_hp
        if events is not None:
            events.append(
                f"{self.name} heals for {restored} HP (HP: {self._current_hp}/{self._max_hp})."
            )
        return restored

    def start_turn(self, events: list[str] | None = None) -> None:
        for cond in list(self._conditions):
            if not self.is_alive:
                break
            cond.on_turn_start(self, events=events)

    def end_turn(self, events: list[str] | None = None) -> None:
        surviving: list[Condition] = []
        for cond in self._conditions:
            if cond.on_turn_end(self, events=events):
                surviving.append(cond)
            elif events is not None:
                events.append(f"Condition [{cond.name}] on {self.name} expired.")
        self._conditions = surviving


class PlayerCharacter(Creature):
    def __init__(
        self,
        entity_id: str,
        name: str,
        character_class: str,
        level: int,
        max_hp: int,
        base_ac: int,
        ability_scores: dict[Ability, int],
        proficient_abilities: set[Ability] | None = None,
    ):
        prof_bonus = 2 + ((level - 1) // 4)
        super().__init__(
            entity_id,
            name,
            max_hp,
            base_ac,
            ability_scores,
            proficiency_bonus=prof_bonus,
        )
        self.character_class = character_class
        self.level = level
        self._proficient_abilities = set(proficient_abilities or ())

    def saving_throw_modifier(self, ability: Ability) -> int:
        mod = self.ability_modifier(ability)
        if ability in self._proficient_abilities:
            mod += self._proficiency_bonus
        return mod


class Monster(Creature):
    def __init__(
        self,
        entity_id: str,
        name: str,
        max_hp: int,
        base_ac: int,
        ability_scores: dict[Ability, int],
        resistances: set[DamageType] | None = None,
    ):
        super().__init__(
            entity_id,
            name,
            max_hp,
            base_ac,
            ability_scores,
            resistances=resistances,
        )


class Object(Entity):
    """Satisfies IDamageable structurally without inheriting from Creature."""

    def __init__(
        self,
        entity_id: str,
        name: str,
        hp: int = 8,
        ac: int = 10,
        position: tuple[int, int] = (5, 0),
    ):
        super().__init__(entity_id, name, position)
        self.hp = hp
        self.armor_class = ac
        self.exploded = False

    @property
    def is_alive(self) -> bool:
        return self.hp > 0

    def take_damage(
        self, amount: int, damage_type: DamageType, events: list[str] | None = None
    ) -> int:
        if amount <= 0 or not self.is_alive:
            return 0
        lost = min(self.hp, amount)
        self.hp -= lost
        if events is not None:
            events.append(
                f"{self.name} takes {lost} {damage_type.value} damage (HP: {self.hp})."
            )
            if not self.is_alive and not self.exploded:
                self.exploded = True
                events.append(f"*** {self.name} bursts into flames! ***")
        elif not self.is_alive and not self.exploded:
            self.exploded = True
        return lost


# ==============================================================================
# 5. Polymorphic Attack Actions
# ==============================================================================

class AttackAction(ABC):
    def __init__(
        self,
        name: str,
        damage_dice: tuple[int, int],
        damage_type: DamageType,
        proficient: bool = True,
        applies_condition: Condition | None = None,
    ):
        self.name = name
        self.damage_dice: tuple[int, int] = (damage_dice[0], damage_dice[1])
        self.dice_count, self.dice_sides = self.damage_dice
        self.damage_type = damage_type
        self.proficient = proficient
        self._applies_condition = applies_condition

    @abstractmethod
    def attack_bonus(self, attacker: Creature) -> int:
        pass

    @abstractmethod
    def damage_bonus(self, attacker: Creature) -> int:
        pass

    def on_hit(
        self,
        attacker: Creature,
        target: IDamageable,
        events: list[str] | None = None,
    ) -> None:
        if self._applies_condition and isinstance(target, Creature) and target.is_alive:
            target.add_condition(self._applies_condition.clone(), events=events)

    def execute(
        self,
        attacker: Creature,
        target: IDamageable,
        events: list[str] | None = None,
    ) -> tuple[bool, int]:
        """Returns (hit, damage_dealt) and appends structured event lines."""
        if not attacker.is_alive or not target.is_alive:
            if events is not None:
                events.append(f"{attacker.name} cannot act against {target.name}.")
            return False, 0

        ability = getattr(self, "ability", None)
        if events is not None:
            if ability is not None:
                events.append(
                    f"{attacker.name}: {self.name}: {ability.name}: {attacker.ability_modifier(ability)}"
                )
            else:
                events.append(f"{attacker.name}: {self.name}")

        mode = attacker.resolve_outgoing_attack_mode(target)
        to_hit_mod = self.attack_bonus(attacker)
        roll = DiceRoller.roll_d20(modifier=to_hit_mod, mode=mode, events=events)

        if events is not None:
            events.append(
                f"{attacker.name} uses {self.name} against {target.name} "
                f"[{mode.value}: {roll.d20_rolls} + {to_hit_mod} = {roll.total} vs AC {target.armor_class}]"
            )

        if roll.is_fumble:
            if events is not None:
                events.append("-> Critical fumble! Attack misses.")
            return False, 0

        hit = roll.is_crit or (roll.total >= target.armor_class)
        if not hit:
            if events is not None:
                events.append("-> Miss!")
            return False, 0

        if events is not None:
            crit_note = " (CRITICAL HIT!)" if roll.is_crit else ""
            events.append(f"-> Hit!{crit_note}")

        dice_to_roll = self.dice_count * (2 if roll.is_crit else 1)
        dmg_mod = self.damage_bonus(attacker)
        raw_damage = DiceRoller.roll_dice(
            self.dice_sides, dice_to_roll, modifier=dmg_mod, events=events
        )
        damage_dealt = target.take_damage(max(1, raw_damage), self.damage_type, events=events)
        self.on_hit(attacker, target, events=events)
        return True, damage_dealt


class WeaponAttack(AttackAction):
    def __init__(
        self,
        name: str,
        ability: Ability,
        damage_dice: tuple[int, int],
        damage_type: DamageType,
        proficient: bool = True,
        applies_condition: Condition | None = None,
    ):
        super().__init__(
            name,
            damage_dice,
            damage_type,
            proficient=proficient,
            applies_condition=applies_condition,
        )
        self.ability = ability

    def attack_bonus(self, attacker: Creature) -> int:
        prof = attacker._proficiency_bonus if self.proficient else 0
        return attacker.ability_modifier(self.ability) + prof

    def damage_bonus(self, attacker: Creature) -> int:
        return attacker.ability_modifier(self.ability)


class SpellAttack(AttackAction):
    def __init__(
        self,
        name: str,
        ability: Ability,
        damage_dice: tuple[int, int],
        damage_type: DamageType,
        proficient: bool = True,
        applies_condition: Condition | None = None,
    ):
        super().__init__(
            name,
            damage_dice,
            damage_type,
            proficient=proficient,
            applies_condition=applies_condition,
        )
        self.ability = ability

    def attack_bonus(self, attacker: Creature) -> int:
        prof = attacker._proficiency_bonus if self.proficient else 0
        return attacker.ability_modifier(self.ability) + prof

    def damage_bonus(self, attacker: Creature) -> int:
        return 0


# ==============================================================================
# 6. Combat State Machine (Non-Blocking / Event-Driven)
# ==============================================================================

class CombatEncounter:
    def __init__(
        self,
        combatants: list[Creature],
        action_map: dict[str, list[AttackAction]],
        max_rounds: int = 10,
    ):
        self.combatants = combatants
        self.action_map = action_map
        self.max_rounds = max_rounds
        self.round_number = 0
        self.turn_order: list[Creature] = []
        self.turn_index = 0
        self.initiative_rolled = False

    def _alive_monsters(self) -> list[Monster]:
        return [c for c in self.combatants if isinstance(c, Monster) and c.is_alive]

    def _alive_players(self) -> list[PlayerCharacter]:
        return [
            c for c in self.combatants if isinstance(c, PlayerCharacter) and c.is_alive
        ]

    def _check_status(self, events: list[str]) -> str:
        if not self._alive_monsters():
            events.append(f"Victory! Party wins in {self.round_number} round(s).")
            return "VICTORY"
        if not self._alive_players():
            events.append(f"Defeat! Party falls in {self.round_number} round(s).")
            return "DEFEAT"
        if self.round_number >= self.max_rounds:
            events.append(
                f"Encounter reached max rounds ({self.max_rounds}) without a decisive finish."
            )
            return "MAX_ROUNDS"
        return "IN_PROGRESS"

    def start_encounter(self) -> StepOutcome:
        events: list[str] = ["=== INITIATIVE ==="]
        for c in self.combatants:
            c.roll_initiative(events=events)
        self.turn_order = sorted(
            self.combatants, key=lambda c: c.initiative, reverse=True
        )
        self.round_number = 1
        self.turn_index = 0
        self.initiative_rolled = True
        events.append(f"=== ROUND {self.round_number} / {self.max_rounds} ===")
        status = self._check_status(events)
        return StepOutcome(
            events=events,
            round_number=self.round_number,
            max_rounds=self.max_rounds,
            status=status,
        )

    def _advance_turn_pointer(self, events: list[str]) -> str:
        self.turn_index += 1
        if self.turn_index >= len(self.turn_order):
            for m in self.combatants:
                if isinstance(m, Monster) and not m.is_alive:
                    events.append(f"[Encounter] {m.name} is defeated.")

            status = self._check_status(events)
            if status != "IN_PROGRESS":
                return status

            if self.round_number >= self.max_rounds:
                events.append(
                    f"Encounter reached max rounds ({self.max_rounds}) without a decisive finish."
                )
                return "MAX_ROUNDS"

            self.round_number += 1
            self.turn_index = 0
            events.append(f"=== ROUND {self.round_number} / {self.max_rounds} ===")
        return self._check_status(events)

    def resolve_turn(
        self,
        action_index: int = 0,
        target_index: int = 0,
    ) -> StepOutcome:
        """Resolves a single actor's turn using explicit indices chosen by the client."""
        events: list[str] = []
        if not self.initiative_rolled:
            init_outcome = self.start_encounter()
            events.extend(init_outcome.events)

        status = self._check_status(events)
        if status != "IN_PROGRESS":
            return StepOutcome(
                events=events,
                round_number=self.round_number,
                max_rounds=self.max_rounds,
                status=status,
            )

        while self.turn_index < len(self.turn_order):
            actor = self.turn_order[self.turn_index]
            if not actor.is_alive:
                status = self._advance_turn_pointer(events)
                if status != "IN_PROGRESS":
                    return StepOutcome(
                        events=events,
                        round_number=self.round_number,
                        max_rounds=self.max_rounds,
                        status=status,
                    )
                continue

            events.append(
                f"-- {actor.name}'s Turn (HP: {actor.current_hp}/{actor.max_hp}) --"
            )
            actor.start_turn(events=events)
            if not actor.is_alive:
                events.append(f"{actor.name} has fallen!")
                actor.end_turn(events=events)
                status = self._advance_turn_pointer(events)
                return StepOutcome(
                    events=events,
                    round_number=self.round_number,
                    max_rounds=self.max_rounds,
                    status=status,
                )

            targets: list[Creature] = (
                self._alive_monsters()
                if isinstance(actor, PlayerCharacter)
                else self._alive_players()
            )
            if not targets:
                status = self._check_status(events)
                return StepOutcome(
                    events=events,
                    round_number=self.round_number,
                    max_rounds=self.max_rounds,
                    status=status,
                )

            if isinstance(actor, Monster):
                target = targets[secrets.randbelow(len(targets))]
            else:
                safe_target_idx = (
                    target_index if 0 <= target_index < len(targets) else 0
                )
                target = targets[safe_target_idx]

            actions = self.action_map.get(actor.id) or []
            hit = False
            damage_dealt = 0
            if actions:
                safe_action_idx = (
                    action_index if 0 <= action_index < len(actions) else 0
                )
                chosen_action = actions[safe_action_idx]
                hit, damage_dealt = chosen_action.execute(
                    actor, target, events=events
                )

            actor.end_turn(events=events)
            next_status = self._advance_turn_pointer(events)
            return StepOutcome(
                events=events,
                acted=bool(actions),
                hit=hit,
                damage_dealt=damage_dealt,
                target_defeated=not target.is_alive,
                round_number=self.round_number,
                max_rounds=self.max_rounds,
                status=next_status,
            )

        final_status = self._check_status(events)
        return StepOutcome(
            events=events,
            round_number=self.round_number,
            max_rounds=self.max_rounds,
            status=final_status,
        )


if __name__ == "__main__":
    print("starter.py loaded directly; import this module from FastAPI.")