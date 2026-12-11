import json
import time
import uuid
from js import Object, WebSocketPair
from workers import DurableObject, Response


# Combatant roles that belong to the Game Master's (non-player) side. Scenarios
# use "monster", but "npc"/"enemy" variants are treated identically.
ENEMY_ROLES = ("monster", "npc", "enemy")


def _new_actor_id() -> str:
    return uuid.uuid4().hex[:10]


def _normalize_narrative_entries(state_dict: dict) -> list[str]:
    raw_entries = state_dict.get("narrative_entries")
    entries: list[str] = []
    if isinstance(raw_entries, list):
        for item in raw_entries:
            if isinstance(item, str):
                cleaned = item.strip()
                if cleaned and (not entries or entries[-1] != cleaned):
                    entries.append(cleaned)

    if not entries and isinstance(state_dict.get("narrative"), str):
        for part in state_dict["narrative"].split("\n\n"):
            cleaned = part.strip()
            if cleaned and (not entries or entries[-1] != cleaned):
                entries.append(cleaned)

    return entries


def _coerce_ttl_seconds(ttl_seconds, default_ttl: int) -> int:
    if ttl_seconds is None or isinstance(ttl_seconds, bool):
        return default_ttl
    if isinstance(ttl_seconds, (int, float)):
        return int(ttl_seconds)
    try:
        return int(ttl_seconds)
    except (TypeError, ValueError):
        return default_ttl


def _coerce_should_broadcast(broadcast) -> bool:
    if broadcast is None:
        return True
    if isinstance(broadcast, bool):
        return broadcast
    # Pyodide RPC may pass a JsProxy/JsDict if kwargs are marshaled unexpectedly;
    # default to True so state broadcasts are not silently dropped.
    if hasattr(broadcast, "to_py") or isinstance(broadcast, dict):
        return True
    return bool(broadcast)


def _now_ms() -> int:
    return int(time.time() * 1000)


def last_action_meta(
    action_type: str,
    actor_user_id: str | None = None,
    summary: str | None = None,
) -> dict:
    """Describe the most recent state-mutating action for all clients."""
    return {
        "type": action_type,
        "actorUserId": actor_user_id or "",
        "summary": summary or "",
        "at": _now_ms(),
    }


class GameSession(DurableObject):
    DEFAULT_TTL_SECONDS = 3600

    def _ensure_table(self) -> None:
        self.ctx.storage.sql.exec(
            """
            CREATE TABLE IF NOT EXISTS session_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                state_json TEXT NOT NULL
            )
            """
        )

    async def get_state(self) -> dict | None:
        self._ensure_table()
        cursor = self.ctx.storage.sql.exec(
            "SELECT state_json FROM session_state WHERE id = 1"
        )
        rows = list(cursor)
        if not rows:
            return None
        state_dict = json.loads(rows[0]["state_json"])
        if isinstance(state_dict, dict):
            entries = _normalize_narrative_entries(state_dict)
            state_dict["narrative_entries"] = entries
            state_dict["narrative"] = "\n\n".join(entries)
            if not isinstance(state_dict.get("claimed_pcs"), list):
                state_dict["claimed_pcs"] = []
            if not isinstance(state_dict.get("active_npcs"), list):
                state_dict["active_npcs"] = []
        return state_dict

    async def save_state(
        self,
        state: dict | str,
        ttl_seconds: int | None = None,
        broadcast: bool = True,
    ) -> dict:
        self._ensure_table()
        state_dict = json.loads(state) if isinstance(state, str) else dict(state)
        entries = _normalize_narrative_entries(state_dict)
        state_dict["narrative_entries"] = entries
        state_dict["narrative"] = "\n\n".join(entries)
        if not isinstance(state_dict.get("claimed_pcs"), list):
            state_dict["claimed_pcs"] = []
        if not isinstance(state_dict.get("active_npcs"), list):
            state_dict["active_npcs"] = []

        encoded = json.dumps(state_dict)
        self.ctx.storage.sql.exec(
            """
            INSERT INTO session_state (id, state_json)
            VALUES (1, ?)
            ON CONFLICT(id) DO UPDATE SET state_json = excluded.state_json
            """,
            encoded,
        )
        effective_ttl = _coerce_ttl_seconds(ttl_seconds, self.DEFAULT_TTL_SECONDS)
        if effective_ttl > 0:
            await self.schedule_expiry(effective_ttl)

        if _coerce_should_broadcast(broadcast):
            await self.broadcast_state(state_dict)

        return state_dict

    async def sync_roster(
        self,
        user_id: str | None = None,
        claimed_pcs: list[dict] | None = None,
        active_npcs: list[dict] | None = None,
        combatants: list[dict] | None = None,
    ) -> dict:
        state = await self.get_state()
        if state is None:
            return {
                "ok": False,
                "status_code": 404,
                "error": "Game session not found.",
            }

        actor_id = (user_id or "").strip()
        pc_list = [item for item in (claimed_pcs or []) if isinstance(item, dict)]
        npc_list = [item for item in (active_npcs or []) if isinstance(item, dict)]

        claimed_by_id = {
            str(pc.get("id")): (str(pc.get("claimedBy") or actor_id or "player"))
            for pc in pc_list
            if pc.get("id")
        }
        active_npc_ids = {
            str(npc.get("id")) for npc in npc_list if npc.get("id")
        }

        source_combatants = (
            combatants
            if isinstance(combatants, list) and len(combatants) > 0
            else (state.get("combatants") or [])
        )
        updated_combatants: list[dict] = []

        for item in source_combatants:
            if not isinstance(item, dict):
                continue
            entry = dict(item)
            cid = str(entry.get("id") or "")
            role = str(entry.get("role") or "player").lower()

            if cid in claimed_by_id:
                entry["role"] = "player"
                owner = claimed_by_id[cid]
                entry["owner_user_id"] = owner
                entry["controllers"] = [owner] if owner else []
            elif cid in active_npc_ids:
                if role not in ENEMY_ROLES:
                    entry["role"] = "monster"
                entry["owner_user_id"] = (
                    entry.get("owner_user_id") or state.get("gm_user_id") or "gm"
                )
                entry["controllers"] = []
            elif role in ENEMY_ROLES:
                entry["owner_user_id"] = None
                entry["controllers"] = []
            else:
                owner = claimed_by_id.get(cid)
                entry["owner_user_id"] = owner
                entry["controllers"] = [owner] if owner else []

            updated_combatants.append(entry)

        members = state.get("members")
        if not isinstance(members, dict):
            members = {}
            state["members"] = members

        if actor_id and actor_id not in members:
            non_gm_count = sum(
                1
                for m in members.values()
                if isinstance(m, dict) and m.get("role") != "gm"
            )
            members[actor_id] = {
                "display_name": f"Player {non_gm_count + 1}",
                "role": "gm" if actor_id == state.get("gm_user_id") else "player",
                "combatant_ids": [],
            }

        for member_id, member_data in members.items():
            if not isinstance(member_data, dict):
                continue
            member_data["combatant_ids"] = [
                str(c.get("id"))
                for c in updated_combatants
                if c.get("owner_user_id") == member_id
            ]

        state["combatants"] = updated_combatants
        state["claimed_pcs"] = pc_list
        state["active_npcs"] = npc_list
        state["last_action"] = last_action_meta(
            "roster",
            actor_id,
            f"{len(pc_list)} PC(s) / {len(npc_list)} NPC(s)",
        )

        saved_state = await self.save_state(state, None, True)
        return {
            "ok": True,
            "status_code": 200,
            "payload": {
                "game_id": saved_state.get("game_id", ""),
                "user_id": actor_id,
                "claimed_pcs": saved_state.get("claimed_pcs", []),
                "active_npcs": saved_state.get("active_npcs", []),
                "state": saved_state,
            },
        }

    async def append_narrative(self, narrative: str) -> dict:
        state = await self.get_state()
        if state is None:
            return {
                "ok": False,
                "status_code": 404,
                "error": "Game session not found.",
            }

        cleaned = str(narrative or "").strip()
        entries = _normalize_narrative_entries(state)
        if cleaned and (not entries or entries[-1] != cleaned):
            entries.append(cleaned)

        state["narrative_entries"] = entries
        state["narrative"] = "\n\n".join(entries)
        state["last_action"] = last_action_meta("narrative", None, cleaned[:120])
        saved_state = await self.save_state(state, None, True)
        return {
            "ok": True,
            "status_code": 200,
            "payload": {
                "game_id": saved_state.get("game_id", ""),
                "narrative": saved_state.get("narrative", ""),
                "narrative_entries": saved_state.get("narrative_entries", []),
                "state": saved_state,
            },
        }

    async def schedule_expiry(self, ttl_seconds: int = DEFAULT_TTL_SECONDS) -> None:
        alarm_ms = int((time.time() + ttl_seconds) * 1000)
        await self.ctx.storage.setAlarm(alarm_ms)

    async def alarm(self, alarm_info=None) -> None:
        await self.ctx.storage.deleteAlarm()
        await self.ctx.storage.deleteAll()

    async def init_session(
        self,
        state: dict | str,
        gm_user_id: str,
        game_id: str | None = None,
    ) -> dict:
        state_dict = json.loads(state) if isinstance(state, str) else dict(state)
        members = state_dict.get("members")
        if not isinstance(members, dict):
            members = {}

        existing_gm = members.get(gm_user_id)
        gm_name = (
            str(existing_gm["display_name"])
            if isinstance(existing_gm, dict) and existing_gm.get("display_name")
            else "Game Master"
        )
        gm_combatants = (
            list(existing_gm.get("combatant_ids") or [])
            if isinstance(existing_gm, dict)
            else []
        )

        members[gm_user_id] = {
            "display_name": gm_name,
            "role": "gm",
            "combatant_ids": gm_combatants,
        }

        if game_id and not state_dict.get("game_id"):
            state_dict["game_id"] = game_id
        state_dict["gm_user_id"] = gm_user_id
        state_dict["members"] = members
        state_dict["last_action"] = last_action_meta(
            "create", gm_user_id, game_id or ""
        )
        return await self.save_state(state_dict, None, True)

    def _assign_combatant_in_state(
        self,
        state: dict,
        actor_id: str,
        combatant_id: str,
        takeover: bool = False,
    ) -> tuple[bool, int, str | None]:
        members = state.get("members")
        if not isinstance(members, dict) or actor_id not in members:
            return False, 403, "Session member not found."

        combatants = state.get("combatants")
        if not isinstance(combatants, list):
            combatants = []

        target = next(
            (c for c in combatants if isinstance(c, dict) and c.get("id") == combatant_id),
            None,
        )
        if target is None:
            return False, 404, f"Combatant '{combatant_id}' not found."

        if (target.get("role") or "player") != "player":
            return False, 400, "Only player combatants can be claimed."

        current_owner = target.get("owner_user_id")
        controllers = list(target.get("controllers") or [])
        if current_owner and current_owner not in controllers:
            controllers.append(current_owner)

        allow_shared = bool(target.get("allow_takeover") or target.get("co_control"))

        if current_owner and current_owner != actor_id and not allow_shared:
            return (
                False,
                409,
                f"{target.get('name', combatant_id)} is already claimed and does not allow co-control or takeover.",
            )

        if not current_owner:
            if actor_id not in controllers:
                controllers.append(actor_id)
            target["controllers"] = controllers
            target["owner_user_id"] = actor_id
        elif takeover and allow_shared and current_owner != actor_id:
            controllers = [uid for uid in controllers if uid != current_owner]
            if actor_id not in controllers:
                controllers.append(actor_id)
            target["controllers"] = controllers
            target["owner_user_id"] = actor_id

            prev_member = members.get(current_owner)
            if isinstance(prev_member, dict):
                prev_list = list(prev_member.get("combatant_ids") or [])
                prev_member["combatant_ids"] = [
                    cid for cid in prev_list if cid != combatant_id
                ]
        else:
            if actor_id not in controllers:
                controllers.append(actor_id)
            target["controllers"] = controllers

        member_entry = members[actor_id]
        if isinstance(member_entry, dict):
            claimed_ids = list(member_entry.get("combatant_ids") or [])
            if combatant_id not in claimed_ids:
                claimed_ids.append(combatant_id)
            member_entry["combatant_ids"] = claimed_ids

        return True, 200, None

    async def unclaim_combatant(
        self,
        user_id: str,
        combatant_id: str | None = None,
        combatant_ids: list[str] | None = None,
    ) -> dict:
        state = await self.get_state()
        if state is None:
            return {
                "ok": False,
                "status_code": 404,
                "error": "Game session not found.",
            }

        actor_id = (user_id or "").strip()
        members = state.get("members")
        if not isinstance(members, dict) or not actor_id or actor_id not in members:
            return {
                "ok": False,
                "status_code": 403,
                "error": "Caller is not a session member.",
            }

        raw_ids = ([combatant_id] if combatant_id else []) + list(combatant_ids or [])
        target_ids = {str(cid).strip() for cid in raw_ids if cid and str(cid).strip()}
        if not target_ids:
            return {
                "ok": False,
                "status_code": 400,
                "error": "combatant_id is required to unclaim.",
            }

        member_entry = members.get(actor_id)
        is_gm = (
            isinstance(member_entry, dict) and member_entry.get("role") == "gm"
        ) or bool(state.get("gm_user_id") and actor_id == state.get("gm_user_id"))

        combatants = state.get("combatants")
        if not isinstance(combatants, list):
            combatants = []

        released_ids: list[str] = []
        for item in combatants:
            if not isinstance(item, dict) or item.get("id") not in target_ids:
                continue
            cid = str(item.get("id"))
            owner_id = item.get("owner_user_id")
            controllers = [
                uid for uid in (item.get("controllers") or []) if isinstance(uid, str)
            ]

            is_owner = owner_id == actor_id
            is_controller = actor_id in controllers
            if not (is_owner or is_controller or is_gm):
                continue

            item["controllers"] = [uid for uid in controllers if uid != actor_id]
            if is_owner or (is_gm and not item["controllers"]):
                item["owner_user_id"] = None
            released_ids.append(cid)

        released_set = set(released_ids)
        if isinstance(member_entry, dict):
            current_claimed = list(member_entry.get("combatant_ids") or [])
            member_entry["combatant_ids"] = [
                cid for cid in current_claimed if cid not in released_set
            ]

        state["claimed_pcs"] = [
            pc
            for pc in (state.get("claimed_pcs") or [])
            if isinstance(pc, dict) and str(pc.get("id")) not in released_set
        ]
        state["active_npcs"] = [
            npc
            for npc in (state.get("active_npcs") or [])
            if isinstance(npc, dict) and str(npc.get("id")) not in released_set
        ]
        state["last_action"] = last_action_meta(
            "unclaim", actor_id, ", ".join(released_ids)
        )

        saved_state = await self.save_state(state, None, True)

        remaining_owned = [
            str(c.get("id"))
            for c in (saved_state.get("combatants") or [])
            if isinstance(c, dict) and c.get("owner_user_id") == actor_id
        ]

        return {
            "ok": True,
            "status_code": 200,
            "payload": {
                "game_id": saved_state.get("game_id", ""),
                "user_id": actor_id,
                "released_combatant_ids": released_ids,
                "combatant_ids": remaining_owned,
                "claimed_pcs": saved_state.get("claimed_pcs", []),
                "active_npcs": saved_state.get("active_npcs", []),
                "state": saved_state,
            },
        }

    async def join_session(
        self,
        display_name: str | None = None,
        combatant_id: str | None = None,
        user_id: str | None = None,
        takeover: bool = False,
    ) -> dict:
        state = await self.get_state()
        if state is None:
            return {
                "ok": False,
                "status_code": 404,
                "error": "Game session not found.",
            }

        members = state.get("members")
        if not isinstance(members, dict):
            members = {}
            state["members"] = members

        actor_id = (user_id or "").strip() or _new_actor_id()
        existing_member = members.get(actor_id)

        provided_name = (display_name or "").strip()
        non_gm_count = sum(
            1
            for m in members.values()
            if isinstance(m, dict) and m.get("role") != "gm"
        )
        if provided_name:
            clean_name = provided_name
        elif isinstance(existing_member, dict) and existing_member.get("display_name"):
            clean_name = str(existing_member["display_name"])
        elif actor_id == state.get("gm_user_id"):
            clean_name = "Game Master"
        else:
            clean_name = f"Player {non_gm_count + 1}"

        if isinstance(existing_member, dict):
            role = existing_member.get("role") or "player"
            claimed_ids = list(existing_member.get("combatant_ids") or [])
        else:
            role = "gm" if actor_id == state.get("gm_user_id") else "player"
            claimed_ids = []

        members[actor_id] = {
            "display_name": clean_name,
            "role": role,
            "combatant_ids": claimed_ids,
        }

        if combatant_id:
            assigned, status_code, err_msg = self._assign_combatant_in_state(
                state=state,
                actor_id=actor_id,
                combatant_id=combatant_id,
                takeover=takeover,
            )
            if not assigned:
                return {
                    "ok": False,
                    "status_code": status_code,
                    "error": err_msg or "Unable to claim combatant.",
                }

        updated_member = members.get(actor_id) or {}
        final_claimed_ids = (
            list(updated_member.get("combatant_ids") or [])
            if isinstance(updated_member, dict)
            else []
        )
        join_summary = clean_name
        if combatant_id:
            join_summary = f"{clean_name} -> {combatant_id}"
        state["last_action"] = last_action_meta("join", actor_id, join_summary)

        saved_state = await self.save_state(state, None, True)
        return {
            "ok": True,
            "status_code": 200,
            "payload": {
                "game_id": state.get("game_id", ""),
                "user_id": actor_id,
                "role": role,
                "combatant_ids": final_claimed_ids,
                "claimed_pcs": saved_state.get("claimed_pcs", []),
                "active_npcs": saved_state.get("active_npcs", []),
                "state": saved_state,
            },
        }

    def _build_sync_payload(self, state: dict) -> str:
        entries = _normalize_narrative_entries(state)
        claimed_pcs = state.get("claimed_pcs") if isinstance(state.get("claimed_pcs"), list) else []
        active_npcs = state.get("active_npcs") if isinstance(state.get("active_npcs"), list) else []
        last_action = state.get("last_action") if isinstance(state.get("last_action"), dict) else None
        last_turn = state.get("last_turn") if isinstance(state.get("last_turn"), dict) else None
        return json.dumps({
            "type": "state_sync",
            "game_id": state.get("game_id", ""),
            "state": state,
            "claimed_pcs": claimed_pcs,
            "active_npcs": active_npcs,
            "narrative": "\n\n".join(entries),
            "narrative_entries": entries,
            "last_action": last_action,
            "last_turn": last_turn,
        })

    async def fetch(self, request):
        return await self.on_fetch(request)

    async def on_fetch(self, request):
        upgrade_header = request.headers.get("Upgrade")
        if not upgrade_header or upgrade_header.lower() != "websocket":
            return Response("Expected WebSocket upgrade", status=426)

        pair = WebSocketPair.new()
        client, server = Object.values(pair)

        self.ctx.acceptWebSocket(server)

        current_state = await self.get_state()
        if current_state is not None:
            server.send(self._build_sync_payload(current_state))

        return Response(None, status=101, web_socket=client)

    async def broadcast_state(self, state: dict | None = None) -> None:
        target_state = state if state is not None else await self.get_state()
        if target_state is None:
            return
        payload = self._build_sync_payload(target_state)
        for ws in self.ctx.getWebSockets():
            try:
                ws.send(payload)
            except Exception:
                pass

    async def webSocketMessage(self, ws, message):
        try:
            data = json.loads(message) if isinstance(message, str) else {}
        except Exception:
            data = {}
        if not isinstance(data, dict):
            return
        msg_type = data.get("type")

        if msg_type == "roster_update":
            # Roster mutations arriving over the socket are applied server-side and
            # then broadcast, so the WebSocket itself is a reliable mutation path
            # (not just a nudge to re-broadcast stored state).
            # Stored combatants are used as the source of truth for HP/turn data;
            # only ownership is derived from the incoming roster selections.
            has_roster = isinstance(data.get("claimed_pcs"), list) or isinstance(
                data.get("active_npcs"), list
            )
            if not has_roster:
                await self.broadcast_state()
                return

            current = await self.get_state()
            if current is None:
                return

            claimed = (
                data.get("claimed_pcs")
                if isinstance(data.get("claimed_pcs"), list)
                else current.get("claimed_pcs", [])
            )
            active = (
                data.get("active_npcs")
                if isinstance(data.get("active_npcs"), list)
                else current.get("active_npcs", [])
            )
            await self.sync_roster(
                user_id=data.get("user_id") or data.get("actor_user_id"),
                claimed_pcs=[item for item in claimed if isinstance(item, dict)],
                active_npcs=[item for item in active if isinstance(item, dict)],
                combatants=None,
            )
            return

        if msg_type == "sync":
            await self.broadcast_state()
            return

        if msg_type == "run_narration":
            # Relay a resolved-turn narration cue to every connected client so
            # the animated "Old sage" textbox appears for the whole party, not
            # just the client that pressed Run. Pure relay: no state mutation,
            # no storage write, so it cannot regress the roster/state flow.
            await self.broadcast_run_narration(data)

    async def broadcast_run_narration(self, data: dict) -> None:
        narration_id = data.get("narration_id")
        if not isinstance(narration_id, str) or not narration_id:
            return
        frame = json.dumps({
            "type": "run_narration",
            "game_id": data.get("game_id", ""),
            "narration_id": narration_id,
            "icon": data.get("icon", ""),
            "badge_text": data.get("badge_text", ""),
            "style_class": data.get("style_class", ""),
            "sub_text": data.get("sub_text", ""),
        })
        for ws in self.ctx.getWebSockets():
            try:
                ws.send(frame)
            except Exception:
                pass

    async def webSocketClose(self, ws, code, reason, wasClean):
        try:
            ws.close(code, reason)
        except Exception:
            pass

    async def webSocketError(self, ws, error):
        pass
