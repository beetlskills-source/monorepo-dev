import json
import secrets
import time
import uuid
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from starter import (
    Ability,
    AttackAction,
    BurningCondition,
    CombatEncounter,
    Condition,
    Creature,
    DamageType,
    DodgingCondition,
    Monster,
    PlayerCharacter,
    PoisonedCondition,
    SpellAttack,
    WeaponAttack,
)

ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ"

# Combatant roles that belong to the Game Master's (non-player) side. Scenarios
# use "monster", but "npc"/"enemy" variants are treated identically.
ENEMY_ROLES = ("monster", "npc", "enemy")

app = FastAPI(title="D&D Rules Engine API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:4321",
        "http://127.0.0.1:4321",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ==============================================================================
# 1. Request / Response Schemas
# ==============================================================================

class JoinGameRequest(BaseModel):
    display_name: str = "Player"
    combatant_id: str | None = None
    user_id: str | None = None
    takeover: bool = False


class UnclaimGameRequest(BaseModel):
    user_id: str
    combatant_id: str | None = None
    combatant_ids: list[str] = Field(default_factory=list)


class RosterCharacterInput(BaseModel):
    id: str
    name: str
    claimedBy: str | None = None


class RosterSyncRequest(BaseModel):
    user_id: str | None = None
    claimed_pcs: list[RosterCharacterInput] = Field(default_factory=list)
    active_npcs: list[RosterCharacterInput] = Field(default_factory=list)
    combatants: list["CombatantInput"] | None = None


class NarrativeAppendRequest(BaseModel):
    narrative: str


class ConditionInput(BaseModel):
    type: str
    duration_rounds: int | None = None
    damage_dice: tuple[int, int] = (1, 6)


class ActionInput(BaseModel):
    kind: str = "weapon"
    name: str
    ability: str
    damage_dice: tuple[int, int] = (1, 8)
    damage_type: str = "SLASHING"
    proficient: bool = True
    applies_condition: ConditionInput | None = None


class CombatantInput(BaseModel):
    id: str
    name: str
    role: str = "player"
    owner_user_id: str | None = None
    controllers: list[str] = Field(default_factory=list)
    allow_takeover: bool = False
    co_control: bool = False
    character_class: str = "Fighter"
    level: int = 1
    max_hp: int = 20
    current_hp: int | None = None
    base_ac: int = 14
    speed: int | None = None
    ability_scores: dict[str, int] = Field(
        default_factory=lambda: {
            "STR": 10,
            "DEX": 10,
            "CON": 10,
            "INT": 10,
            "WIS": 10,
            "CHA": 10,
        }
    )
    proficient_abilities: list[str] = Field(default_factory=list)
    resistances: list[str] = Field(default_factory=list)
    conditions: list[ConditionInput] = Field(default_factory=list)
    initiative: int = 0
    actions: list[ActionInput] = Field(default_factory=list)


class StoredGameState(BaseModel):
    game_id: str | None = None
    round_number: int = 1
    max_rounds: int = 10
    turn_index: int = 0
    initiative_rolled: bool = False
    turn_order_ids: list[str] = Field(default_factory=list)
    status: str = "IN_PROGRESS"
    combatants: list[CombatantInput] = Field(default_factory=list)
    claimed_pcs: list[RosterCharacterInput] = Field(default_factory=list)
    active_npcs: list[RosterCharacterInput] = Field(default_factory=list)
    encounter_id: str | None = None
    encounter_name: str | None = None
    encounter_level: int | None = None
    gm_user_id: str | None = None
    members: dict[str, dict] = Field(default_factory=dict)
    narrative_entries: list[str] = Field(default_factory=list)
    narrative: str = ""
    last_action: dict | None = None
    last_turn: dict | None = None


class PutGameStateRequest(BaseModel):
    state: StoredGameState
    user_id: str | None = None
    broadcast: bool = True


class CreateGameResponse(BaseModel):
    game_id: str
    gm_user_id: str
    state: dict


class TurnActionInput(BaseModel):
    actor_user_id: str | None = None
    action_index: int = 0
    target_index: int = 0
    combatants: list[CombatantInput] | None = None
    pc_cue: str | None = None
    monster_cue: str | None = None


class CombatantStateOutput(BaseModel):
    id: str
    name: str
    role: str
    owner_user_id: str | None = None
    controllers: list[str] = Field(default_factory=list)
    allow_takeover: bool = False
    current_hp: int
    max_hp: int
    armor_class: int
    initiative: int
    is_alive: bool
    conditions: list[str]


class ResolveTurnResponse(BaseModel):
    events: list[str]
    acted: bool
    hit: bool
    damage_dealt: int
    target_defeated: bool
    round_number: int
    max_rounds: int
    turn_index: int
    turn_order_ids: list[str]
    status: str
    combatants: list[CombatantStateOutput] = Field(default_factory=list)


# ==============================================================================
# 2. Hydration & Authorization Helpers
# ==============================================================================

def _normalize_game_id(game_id: str) -> str:
    return game_id.strip().upper()


def _generate_game_code(length: int = 6) -> str:
    return "".join(secrets.choice(ROOM_CODE_ALPHABET) for _ in range(length))


def _stamp_action(
    session: StoredGameState,
    action_type: str,
    actor_user_id: str | None = None,
    summary: str | None = None,
) -> None:
    session.last_action = {
        "type": action_type,
        "actorUserId": actor_user_id or "",
        "summary": summary or "",
        "at": int(time.time() * 1000),
    }


def _get_session_stub(request: Request, game_id: str):
    env = request.scope["env"]
    return env.GAME_SESSIONS.getByName(_normalize_game_id(game_id))


def _parse_ability(name: str) -> Ability:
    key = name.strip().upper()
    if key not in Ability.__members__:
        raise HTTPException(status_code=422, detail=f"Invalid ability: {name}")
    return Ability[key]


def _parse_damage_type(name: str) -> DamageType:
    key = name.strip().upper()
    if key not in DamageType.__members__:
        raise HTTPException(status_code=422, detail=f"Invalid damage type: {name}")
    return DamageType[key]


def _build_condition(spec: ConditionInput) -> Condition:
    kind = spec.type.strip().lower()
    if kind == "poisoned":
        return PoisonedCondition(duration_rounds=spec.duration_rounds)
    if kind == "dodging":
        duration = spec.duration_rounds if spec.duration_rounds is not None else 1
        return DodgingCondition(duration_rounds=duration)
    if kind == "burning":
        duration = spec.duration_rounds if spec.duration_rounds is not None else 2
        return BurningCondition(
            damage_dice=spec.damage_dice, duration_rounds=duration
        )
    raise HTTPException(
        status_code=422, detail=f"Unsupported condition type: {spec.type}"
    )


def _serialize_condition(cond: Condition, previous: list[ConditionInput]) -> ConditionInput:
    matched = next((c for c in previous if c.type.lower() == cond.name.lower()), None)
    duration = getattr(cond, "duration_rounds", None)
    if duration is None and matched is not None:
        duration = matched.duration_rounds
    dice = getattr(cond, "damage_dice", None)
    if not isinstance(dice, (list, tuple)) or len(dice) != 2:
        dice = matched.damage_dice if matched is not None else (1, 6)
    return ConditionInput(
        type=cond.name,
        duration_rounds=duration,
        damage_dice=(int(dice[0]), int(dice[1])),
    )


def _build_action(spec: ActionInput) -> AttackAction:
    ability = _parse_ability(spec.ability)
    dmg_type = _parse_damage_type(spec.damage_type)
    cond = _build_condition(spec.applies_condition) if spec.applies_condition else None

    if spec.kind.strip().lower() == "spell":
        return SpellAttack(
            name=spec.name,
            ability=ability,
            damage_dice=spec.damage_dice,
            damage_type=dmg_type,
            proficient=spec.proficient,
            applies_condition=cond,
        )
    return WeaponAttack(
        name=spec.name,
        ability=ability,
        damage_dice=spec.damage_dice,
        damage_type=dmg_type,
        proficient=spec.proficient,
        applies_condition=cond,
    )


def _hydrate_combatant(item: CombatantInput, role_override: str | None = None) -> Creature:
    scores = {_parse_ability(k): v for k, v in item.ability_scores.items()}
    resistances = {_parse_damage_type(d) for d in item.resistances}
    role = (role_override or item.role or "player").strip().lower()

    if role in ENEMY_ROLES:
        creature: Creature = Monster(
            entity_id=item.id,
            name=item.name,
            max_hp=item.max_hp,
            base_ac=item.base_ac,
            ability_scores=scores,
            resistances=resistances,
        )
    else:
        prof_abilities = {_parse_ability(a) for a in item.proficient_abilities}
        creature = PlayerCharacter(
            entity_id=item.id,
            name=item.name,
            character_class=item.character_class,
            level=item.level,
            max_hp=item.max_hp,
            base_ac=item.base_ac,
            ability_scores=scores,
            proficient_abilities=prof_abilities,
        )

    if item.current_hp is not None:
        creature._current_hp = max(0, min(item.max_hp, item.current_hp))
    creature.initiative = item.initiative
    for cond_spec in item.conditions:
        creature._conditions.append(_build_condition(cond_spec))
    return creature


def _claimed_pc_owners(session: StoredGameState) -> dict[str, str]:
    return {
        pc.id: (pc.claimedBy or "")
        for pc in session.claimed_pcs
        if pc.id
    }


def _active_npc_ids(session: StoredGameState) -> set[str]:
    return {npc.id for npc in session.active_npcs if npc.id}


def _effective_combatant_role(
    session: StoredGameState, item: CombatantInput
) -> str:
    # An explicit PC claim is authoritative when older state has a stale enemy
    # role; active_npcs is the corresponding source of truth for NPCs.
    if item.id in _claimed_pc_owners(session):
        return "player"
    if item.id in _active_npc_ids(session):
        return item.role if (item.role or "").strip().lower() in ENEMY_ROLES else "monster"
    return (item.role or "player").strip().lower()


def _is_enemy_combatant(session: StoredGameState, item: CombatantInput) -> bool:
    return _effective_combatant_role(session, item) in ENEMY_ROLES


def _is_gm(session: StoredGameState, actor_user_id: str) -> bool:
    member = session.members.get(actor_user_id)
    if isinstance(member, dict) and member.get("role") == "gm":
        return True
    return bool(session.gm_user_id and actor_user_id == session.gm_user_id)


def _can_control_combatant(
    session: StoredGameState,
    actor_user_id: str,
    item: CombatantInput,
) -> bool:
    if _is_enemy_combatant(session, item):
        return _is_gm(session, actor_user_id)

    member = session.members.get(actor_user_id)
    if not isinstance(member, dict):
        return False

    owner_id = _claimed_pc_owners(session).get(item.id) or item.owner_user_id
    controllers = set(item.controllers or [])
    if owner_id:
        controllers.add(owner_id)

    allow_shared = bool(item.allow_takeover or item.co_control)

    if owner_id == actor_user_id or actor_user_id in controllers:
        return True
    if _is_gm(session, actor_user_id):
        return owner_id is None or allow_shared
    return False


# ==============================================================================
# 3. API Routes
# ==============================================================================

@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/games", response_model=CreateGameResponse)
async def create_game(request: Request, initial: StoredGameState | None = None):
    game_id = _generate_game_code(6)
    for _ in range(5):
        candidate = _generate_game_code(6)
        candidate_stub = _get_session_stub(request, candidate)
        if await candidate_stub.get_state() is None:
            game_id = candidate
            break

    gm_user_id = uuid.uuid4().hex[:10]
    stub = _get_session_stub(request, game_id)

    starting = initial or StoredGameState()
    starting.game_id = game_id
    entries = [e.strip() for e in (starting.narrative_entries or []) if e and e.strip()]
    if not entries and starting.narrative and starting.narrative.strip():
        entries = [part.strip() for part in starting.narrative.split("\n\n") if part.strip()]
    starting.narrative_entries = entries
    starting.narrative = "\n\n".join(entries)
    _stamp_action(starting, "create", gm_user_id, game_id)
    starting_json = json.dumps(starting.model_dump(mode="json"))

    saved = await stub.init_session(starting_json, gm_user_id, game_id)

    return CreateGameResponse(
        game_id=game_id,
        gm_user_id=gm_user_id,
        state=saved if isinstance(saved, dict) else {},
    )


@app.get("/games/{game_id}")
async def get_game(request: Request, game_id: str, user_id: str | None = None):
    normalized_id = _normalize_game_id(game_id)
    stub = _get_session_stub(request, normalized_id)
    state = await stub.get_state()
    if state is None:
        raise HTTPException(status_code=404, detail="Game session not found")

    public_state = dict(state)
    entries = list(public_state.get("narrative_entries") or [])
    narrative_text = public_state.get("narrative") or "\n\n".join(entries)
    public_state["narrative_entries"] = entries
    public_state["narrative"] = narrative_text
    return {
        "game_id": normalized_id,
        "state": public_state,
        "narrative": narrative_text,
        "narrative_entries": entries,
    }


@app.post("/games/{game_id}/join")
async def join_game(request: Request, game_id: str, req: JoinGameRequest):
    normalized_id = _normalize_game_id(game_id)
    stub = _get_session_stub(request, normalized_id)
    result = await stub.join_session(
        req.display_name,
        req.combatant_id,
        req.user_id,
        req.takeover,
    )
    ok = bool(result.get("ok"))
    status_code = int(result.get("status_code") or (200 if ok else 400))
    if not ok:
        raise HTTPException(
            status_code=status_code, detail=result.get("error") or "Join failed"
        )
    payload = dict(result.get("payload") or {})
    return payload


@app.post("/games/{game_id}/roster")
async def sync_game_roster(request: Request, game_id: str, req: RosterSyncRequest):
    normalized_id = _normalize_game_id(game_id)
    stub = _get_session_stub(request, normalized_id)
    raw_state = await stub.get_state()
    if raw_state is None:
        raise HTTPException(status_code=404, detail="Game session not found")

    session = StoredGameState.model_validate(raw_state)
    actor_id = (req.user_id or "").strip()
    claimed_by_id = {
        pc.id: (pc.claimedBy or actor_id or "player")
        for pc in req.claimed_pcs
        if pc.id
    }
    active_npc_ids = {npc.id for npc in req.active_npcs if npc.id}
    source_combatants = req.combatants if req.combatants else session.combatants

    for item in source_combatants:
        role = (item.role or "player").strip().lower()
        if item.id in claimed_by_id:
            item.role = "player"
            owner = claimed_by_id[item.id]
            item.owner_user_id = owner
            item.controllers = [owner] if owner else []
        elif item.id in active_npc_ids:
            if role not in ENEMY_ROLES:
                item.role = "monster"
            item.owner_user_id = item.owner_user_id or session.gm_user_id or "gm"
            item.controllers = []
        elif role in ENEMY_ROLES:
            item.owner_user_id = None
            item.controllers = []
        else:
            owner = claimed_by_id.get(item.id)
            item.owner_user_id = owner
            item.controllers = [owner] if owner else []

    if actor_id and actor_id not in session.members:
        non_gm_count = sum(
            1
            for m in session.members.values()
            if isinstance(m, dict) and m.get("role") != "gm"
        )
        session.members[actor_id] = {
            "display_name": f"Player {non_gm_count + 1}",
            "role": "gm" if actor_id == session.gm_user_id else "player",
            "combatant_ids": [],
        }

    for member_id, member_data in session.members.items():
        if isinstance(member_data, dict):
            member_data["combatant_ids"] = [
                c.id for c in source_combatants if c.owner_user_id == member_id
            ]

    session.combatants = source_combatants
    session.claimed_pcs = req.claimed_pcs
    session.active_npcs = req.active_npcs
    session.game_id = normalized_id
    _stamp_action(
        session,
        "roster",
        actor_id,
        f"{len(req.claimed_pcs)} PC(s) / {len(req.active_npcs)} NPC(s)",
    )

    saved = await stub.save_state(json.dumps(session.model_dump(mode="json")), None, True)
    public_state = dict(saved) if isinstance(saved, dict) else session.model_dump(mode="json")
    return {
        "game_id": normalized_id,
        "user_id": actor_id,
        "state": public_state,
    }


@app.put("/games/{game_id}/state")
async def put_game_state(request: Request, game_id: str, req: PutGameStateRequest):
    normalized_id = _normalize_game_id(game_id)
    stub = _get_session_stub(request, normalized_id)
    raw_state = await stub.get_state()
    if raw_state is None:
        raise HTTPException(status_code=404, detail="Game session not found")

    session = req.state
    session.game_id = normalized_id

    existing_members = raw_state.get("members") if isinstance(raw_state, dict) else {}
    merged_members: dict[str, dict] = (
        dict(existing_members) if isinstance(existing_members, dict) else {}
    )
    if isinstance(session.members, dict):
        for uid, m_data in session.members.items():
            if isinstance(m_data, dict):
                merged_members[uid] = dict(m_data)

    for uid, m_data in merged_members.items():
        if isinstance(m_data, dict):
            m_data["combatant_ids"] = [
                c.id for c in session.combatants if c.owner_user_id == uid
            ]
    session.members = merged_members
    _stamp_action(session, "state", (req.user_id or "").strip())

    saved = await stub.save_state(
        json.dumps(session.model_dump(mode="json")), None, req.broadcast
    )
    public_state = dict(saved) if isinstance(saved, dict) else session.model_dump(mode="json")

    return {
        "game_id": normalized_id,
        "user_id": (req.user_id or "").strip(),
        "state": public_state,
    }


@app.post("/games/{game_id}/unclaim")
async def unclaim_character(request: Request, game_id: str, req: UnclaimGameRequest):
    normalized_id = _normalize_game_id(game_id)
    stub = _get_session_stub(request, normalized_id)
    raw_state = await stub.get_state()
    if raw_state is None:
        raise HTTPException(status_code=404, detail="Game session not found")

    session = StoredGameState.model_validate(raw_state)
    user_id = req.user_id.strip()
    if not user_id or user_id not in session.members:
        raise HTTPException(status_code=403, detail="Caller is not a session member")

    target_ids = {
        cid.strip()
        for cid in ([req.combatant_id] if req.combatant_id else []) + list(req.combatant_ids or [])
        if cid and cid.strip()
    }
    if not target_ids:
        raise HTTPException(status_code=400, detail="combatant_id is required to unclaim")

    caller_is_gm = _is_gm(session, user_id)
    released_ids: list[str] = []

    for item in session.combatants:
        if item.id not in target_ids:
            continue
        is_owner = item.owner_user_id == user_id
        is_controller = user_id in (item.controllers or [])
        if not (is_owner or is_controller or caller_is_gm):
            continue

        item.controllers = [uid for uid in (item.controllers or []) if uid != user_id]
        if is_owner or (caller_is_gm and not item.controllers):
            item.owner_user_id = None
        released_ids.append(item.id)

    released_set = set(released_ids)
    member_record = session.members.get(user_id)
    if isinstance(member_record, dict) and isinstance(member_record.get("combatant_ids"), list):
        member_record["combatant_ids"] = [
            cid for cid in member_record["combatant_ids"] if cid not in released_set
        ]

    session.claimed_pcs = [
        pc for pc in session.claimed_pcs if pc.id not in released_set
    ]
    session.active_npcs = [
        npc for npc in session.active_npcs if npc.id not in released_set
    ]
    session.game_id = normalized_id
    _stamp_action(session, "unclaim", user_id, ", ".join(released_ids))

    saved = await stub.save_state(json.dumps(session.model_dump(mode="json")), None, True)
    public_state = dict(saved) if isinstance(saved, dict) else session.model_dump(mode="json")

    owned_combatant_ids = [
        c.id for c in session.combatants if c.owner_user_id == user_id
    ]

    return {
        "game_id": normalized_id,
        "user_id": user_id,
        "released_combatant_ids": released_ids,
        "combatant_ids": owned_combatant_ids,
        "state": public_state,
    }


@app.post("/games/{game_id}/narrative")
async def append_game_narrative(
    request: Request, game_id: str, req: NarrativeAppendRequest
):
    normalized_id = _normalize_game_id(game_id)
    stub = _get_session_stub(request, normalized_id)
    result = await stub.append_narrative(req.narrative)
    ok = bool(result.get("ok"))
    status_code = int(result.get("status_code") or (200 if ok else 400))
    if not ok:
        raise HTTPException(
            status_code=status_code,
            detail=result.get("error") or "Failed to append narrative",
        )
    payload = dict(result.get("payload") or {})
    return payload


@app.post("/games/{game_id}/resolve-turn", response_model=ResolveTurnResponse)
async def resolve_turn(
    request: Request, game_id: str, move: TurnActionInput
) -> ResolveTurnResponse:
    normalized_id = _normalize_game_id(game_id)
    stub = _get_session_stub(request, normalized_id)
    raw_state = await stub.get_state()
    if raw_state is None:
        raise HTTPException(status_code=404, detail="Game session not found")

    session = StoredGameState.model_validate(raw_state)

    if not move.actor_user_id or move.actor_user_id not in session.members:
        raise HTTPException(status_code=403, detail="Caller is not a session member")

    client_items_by_id = {
        c.id: c for c in (move.combatants or [])
    }

    claimed_pc_ids = set(_claimed_pc_owners(session))
    active_npc_ids = _active_npc_ids(session)
    selected_ids = claimed_pc_ids | active_npc_ids
    selected_items = [
        item for item in session.combatants if item.id in selected_ids
    ]

    item_by_id: dict[str, CombatantInput] = {}
    combatants: list[Creature] = []
    action_map: dict[str, list[AttackAction]] = {}

    for item in selected_items:
        client_item = client_items_by_id.get(item.id)
        if not item.actions and client_item and client_item.actions:
            item.actions = client_item.actions

        effective_role = _effective_combatant_role(session, item)
        creature = _hydrate_combatant(item, effective_role)
        combatants.append(creature)
        item_by_id[creature.id] = item
        action_map[creature.id] = [_build_action(act) for act in item.actions]

    encounter = CombatEncounter(
        combatants=combatants,
        action_map=action_map,
        max_rounds=session.max_rounds,
    )
    encounter.round_number = session.round_number
    encounter.turn_index = session.turn_index
    encounter.initiative_rolled = session.initiative_rolled

    if session.initiative_rolled:
        creature_by_id = {c.id: c for c in combatants}
        ordered: list[Creature] = []
        seen: set[str] = set()
        for cid in session.turn_order_ids:
            if cid in creature_by_id and cid not in seen:
                ordered.append(creature_by_id[cid])
                seen.add(cid)
        for c in sorted(combatants, key=lambda x: x.initiative, reverse=True):
            if c.id not in seen:
                ordered.append(c)
                seen.add(c.id)
        encounter.turn_order = ordered
        if encounter.turn_order:
            encounter.turn_index %= len(encounter.turn_order)

    if encounter.turn_order:
        active_creature = None
        active_idx = encounter.turn_index % len(encounter.turn_order)
        for _ in range(len(encounter.turn_order)):
            candidate = encounter.turn_order[active_idx]
            if candidate.is_alive:
                active_creature = candidate
                break
            active_idx = (active_idx + 1) % len(encounter.turn_order)

        active_item = item_by_id.get(active_creature.id) if active_creature else None
        if active_item:
            if _is_enemy_combatant(session, active_item):
                if not _is_gm(session, move.actor_user_id):
                    raise HTTPException(
                        status_code=403,
                        detail="Only the Game Master can control monster turns",
                    )
            elif not _can_control_combatant(session, move.actor_user_id, active_item):
                raise HTTPException(
                    status_code=403,
                    detail="Not your turn or you do not control the active combatant",
                )

    outcome = encounter.resolve_turn(
        action_index=move.action_index,
        target_index=move.target_index,
    )

    updated_by_id = {c.id: c for c in encounter.combatants}
    for item in session.combatants:
        c = updated_by_id.get(item.id)
        if c is not None:
            item.current_hp = c.current_hp
            item.initiative = c.initiative
            item.conditions = [
                _serialize_condition(cond, item.conditions) for cond in c.conditions
            ]

    session.round_number = outcome.round_number
    session.max_rounds = outcome.max_rounds
    session.turn_index = encounter.turn_index
    session.initiative_rolled = encounter.initiative_rolled
    session.turn_order_ids = [c.id for c in encounter.turn_order]
    session.status = outcome.status
    session.game_id = normalized_id
    _stamp_action(session, "resolve-turn", move.actor_user_id, outcome.status)
    session.last_turn = {
        "roundNumber": outcome.round_number,
        "turnIndex": encounter.turn_index,
        "status": outcome.status,
        "events": list(outcome.events or []),
        "at": int(time.time() * 1000),
    }

    await stub.save_state(json.dumps(session.model_dump(mode="json")), None, True)

    combatant_outputs = [
        CombatantStateOutput(
            id=c.id,
            name=c.name,
            role=(
                _effective_combatant_role(session, item_by_id[c.id])
                if c.id in item_by_id
                else "player"
            ),
            owner_user_id=item_by_id[c.id].owner_user_id if c.id in item_by_id else None,
            controllers=list(item_by_id[c.id].controllers) if c.id in item_by_id else [],
            allow_takeover=bool(
                item_by_id[c.id].allow_takeover or item_by_id[c.id].co_control
            )
            if c.id in item_by_id
            else False,
            current_hp=c.current_hp,
            max_hp=c.max_hp,
            armor_class=c.armor_class,
            initiative=c.initiative,
            is_alive=c.is_alive,
            conditions=[cond.name for cond in c.conditions],
        )
        for c in encounter.combatants
    ]

    return ResolveTurnResponse(
        events=outcome.events,
        acted=outcome.acted,
        hit=outcome.hit,
        damage_dealt=outcome.damage_dealt,
        target_defeated=outcome.target_defeated,
        round_number=outcome.round_number,
        max_rounds=outcome.max_rounds,
        turn_index=encounter.turn_index,
        turn_order_ids=[c.id for c in encounter.turn_order],
        status=outcome.status,
        combatants=combatant_outputs,
    )
