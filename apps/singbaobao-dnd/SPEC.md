# `SPEC.md` — `singbaobao-dnd` ("Saga Time")

> Status: **code-grounded specification**. Every path, endpoint, action, event, state field,
> and binding below was verified against the current contents of `astro-app/` and `rules_engine/`.
> Items that are aspirational, disabled, or diverging from the intended behavior are called out in
> [§12 Gaps & Mismatches](#12-gaps--mismatches) rather than silently documented as working.

## 1. Purpose & Product Intent

`singbaobao-dnd` is a real-time, multiplayer, tabletop-RPG experience modeled on Dungeons & Dragons
(SRD-style) mechanics, with clear kid-friendly framing. Four product intentions are preserved:

1. **Round-robin, turn-by-turn combat.** Encounters progress by **rounds** in **round-robin order**
   and by **individual character turns**. A "round" cycles through the initiative order once;
   a "turn" is a single combatant acting once.
2. **Three participant roles.**
   - **Host** — creates the game and distributes the **Game ID**.
   - **Guest** — joins an existing game via the Game ID.
   - **Player** — a Guest who has claimed at least one Player Character.
3. **Two Cloudflare Workers + edge state.**
   - `astro-app` — Astro SSR UI (Worker `saga-time`).
   - `rules_engine` — FastAPI/Python rules & session logic (Worker `saga-time-rules`).
   - A **Cloudflare Durable Object** (`GameSession`) holding authoritative session state.
   - **WebSockets** for real-time multiplayer sync between all participants at a table.
4. **Real-time shared state.** Both the **party roster** (as users create/join/claim/unclaim
   characters) and the **unified AI-generated story** are broadcast to every connected participant,
   with reconnect and Durable Object hibernation handling.

## 2. Architecture

```
 Browser (Astro SSR page + client scripts)
   │  HTTP  (POST/GET /apis/turn, POST /apis/narrate)
   │  WS    (wss://saga-time-rules.beetlskillsapi.workers.dev/ws?game_id=<GAMEID>)
   ▼  
 saga-time  (astro-app, @astrojs/cloudflare, output: "server")
   │  service binding RULES_ENGINE  →  saga-time-rules
   │  KV binding SESSION (declared)
   ▼
 saga-time-rules  (rules_engine, Python Worker, python_workers flag)
   │  FastAPI ASGI  →  entry.py (Default.fetch)
   │  WebSocket     →  entry.py forwards to Durable Object
   ▼
 GameSession Durable Object (binding GAME_SESSIONS, SQLite-backed)
     • authoritative state_json
     • hibernatable WebSockets (acceptWebSocket / webSocketMessage / close / error)
     • TTL alarm for session expiry
```

- `entry.py` (`Default(WorkerEntrypoint).fetch`) inspects the `Upgrade` header:
  - If `Upgrade: websocket`, it reads `game_id` from the query string (trimmed + uppercased),
    returns `400` if missing, then forwards the request to
    `self.env.GAME_SESSIONS.getByName(game_id)` (the Durable Object stub).
  - Otherwise it delegates to the FastAPI app via `asgi.fetch(app, request, self.env, self.ctx)`.

## 3. Repository Layout (verified)

```
apps/singbaobao-dnd/
├── astro-app/                         # Worker: saga-time (Astro SSR UI)
│   ├── astro.config.mjs               # output:"server", adapter cloudflare()
│   ├── wrangler.jsonc                 # name, assets, service binding, routes, KV, vars
│   ├── package.json                   # name "saga-time"; astro ^7.4.14, @astrojs/cloudflare ^14.4.10
│   ├── public/
│   │   ├── sprites/combatants/*.svg   # 15 combatant portraits (see ASSETS.md)
│   │   ├── favicon.ico, favicon.svg
│   ├── .design/                        # 6 static HTML mockups (design reference only, not built)
│   └── src/
│       ├── layouts/Layout.astro
│       ├── pages/
│       │   ├── index.astro            # main page + inline Claim Characters section
│       │   └── apis/{turn.ts, narrate.ts}
│       ├── components/
│       │   ├── TopSessionHeader.astro
│       │   ├── TakeTurnCard.astro
│       │   ├── CombatTabsCard.astro
│       │   ├── StoryPanel.astro
│       │   └── ClaimCharactersPanel.astro   # present but NOT imported (see §12)
│       ├── scripts/
│       │   ├── gameSession.ts         # session/identity/roster controller
│       │   ├── combatSession.ts       # combat loop + WebSocket lifecycle
│       │   ├── combatClaimPanel.ts    # claim-row controller (see §12)
│       │   ├── combatantSprites.ts    # sprite + lore maps
│       │   ├── combatantModal.ts      # character detail modal
│       │   └── combatTurnEffects.ts   # sprite/turn animations + "Old Sage" floater
│       ├── data/scenarios/*.ts        # EncounterScenario definitions
│       └── styles/global.css
└── rules_engine/                      # Worker: saga-time-rules (Python/FastAPI)
    ├── wrangler.jsonc                 # name, main src/entry.py, DO binding + migration v2
    ├── pyproject.toml                 # name saga-time-rules, requires-python >=3.12
    └── src/
        ├── entry.py                   # WorkerEntrypoint + WS routing
        ├── game_session.py            # GameSession Durable Object
        ├── rules_api.py               # FastAPI app (all HTTP routes)
        ├── starter.py                 # D&D domain model + CombatEncounter
        ├── game1.py                   # legacy demo (stale — see §12)
        └── game2.py                   # legacy demo (stale — see §12)
```

## 4. Roles & Lifecycle

Roles are computed client-side (`gameSession.ts`) and enforced server-side (`rules_api.py`).

| Role | How reached | Identity |
| --- | --- | --- |
| **Host** | Choose "Game Master" mode → **Create Game** → `POST /games` | `actorUserId === gm_user_id` |
| **Guest** | Choose "Player" mode → enter Game ID → **Join Game** → `POST /games/{id}/join` | a member with **no** claimed PC |
| **Player** | A Guest that claims ≥1 Player Character | a member whose `claimed_pcs` / `owner_user_id` includes them |

Client-side role resolution — `getCurrentRoleName()` in `gameSession.ts` returns
`EffectiveRole = "Guest" | "Host" | "Player"`:

- no `gameId` → `"Guest"`.
- `actorUserId === gmUserId` → `"Host"`.
- otherwise, if any Player Character is claimed by the current actor (via `claimed_pcs[].claimedBy`
  or a combatant's `owner_user_id`) → `"Player"`, else `"Guest"`.

Server-side role resolution lives in the Durable Object `members` map, where each entry is
`{ display_name, role: "gm" | "player", combatant_ids: [...] }`. `rules_api.py::_is_gm` treats a
member as GM if `member["role"] == "gm"` **or** the caller equals `gm_user_id`.

Actor identity is persisted per game in **`sessionStorage`** under the key
`dnd_actor_<GAME_ID>` and is round-tripped through `POST /apis/turn` responses.

## 5. Authoritative State Model

Defined in `rules_api.py::StoredGameState` (Python) and mirrored in
`astro-app/src/pages/apis/turn.ts::StoredGameState` (TypeScript). Also stored in the Durable
Object as `session_state.state_json`.

| Field | Type | Meaning |
| --- | --- | --- |
| `game_id` | `string \| null` | 6-char code; also the Durable Object name / routing key. |
| `round_number` | `int` | Current round (starts at `1`). |
| `max_rounds` | `int` | Round cap (default `10`; per-scenario `maxRounds`). |
| `turn_index` | `int` | Pointer into `turn_order_ids` (round-robin cursor). |
| `initiative_rolled` | `bool` | Whether initiative order has been established. |
| `turn_order_ids` | `string[]` | Combatant ids in initiative order (descending initiative). |
| `status` | `string` | `IN_PROGRESS` \| `VICTORY` \| `DEFEAT` \| `MAX_ROUNDS`. |
| `combatants` | `CombatantInput[]` | All combatants (PCs, monsters, NPCs) + their stats/actions. |
| `claimed_pcs` | `RosterCharacterInput[]` | Player Characters claimed this session (`{id, name, claimedBy}`). |
| `active_npcs` | `RosterCharacterInput[]` | NPCs/monsters the Host has made active. |
| `gm_user_id` | `string \| null` | Host identity (10-char hex). |
| `invite_code` | `string \| null` | **Always `null` on all API responses** (see §12). |
| `members` | `Record<user_id, {display_name, role, combatant_ids}>` | Session membership. |
| `narrative_entries` | `string[]` | Append-only story chunks (normalized, de-duplicated adjacent). |
| `narrative` | `string` | `"\n\n".join(narrative_entries)`. |

`CombatantInput` fields: `id, name, role` (`"player" | "monster" | "npc"`), `owner_user_id`,
`controllers[]`, `allow_takeover`, `co_control`, `character_class`, `level`, `max_hp`, `current_hp`,
`base_ac`, `ability_scores{STR,DEX,CON,INT,WIS,CHA}`, `proficient_abilities[]`, `resistances[]`,
`conditions[]`, `initiative`, `actions[]`.

`ActionInput`: `kind` (`"weapon" | "spell"`), `name`, `ability`, `damage_dice` (e.g. `[1,8]`),
`damage_type`, `proficient`, `applies_condition?`.

`ConditionInput`: `type` (`Poisoned | Dodging | Burning`), `duration_rounds`, `damage_dice`.

## 6. HTTP API

### 6.1 Rules engine (`rules_engine/src/rules_api.py`) — canonical endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Liveness → `{"status":"ok"}`. |
| `POST` | `/games` | Create a game. Generates a 6-char `game_id`, mints `gm_user_id`. Body is an optional `StoredGameState` initial state. Returns `CreateGameResponse`. |
| `GET` | `/games/{game_id}` | Read public state (adds `narrative`/`narrative_entries`; strips `invite_code`). |
| `POST` | `/games/{game_id}/join` | Join as a member, optionally claiming `combatant_id` (`takeover` optional). |
| `POST` | `/games/{game_id}/roster` | Sync the roster: updates `claimed_pcs`, `active_npcs`, `combatants[].owner_user_id`, and `members`. |
| `PUT` | `/games/{game_id}/state` | Replace/merge full state; `broadcast` toggles WS fan-out. |
| `POST` | `/games/{game_id}/unclaim` | Release one or more combatants (`combatant_id` / `combatant_ids`). |
| `POST` | `/games/{game_id}/narrative` | Append a story chunk (de-duplicates consecutive identical text). |
| `POST` | `/games/{game_id}/resolve-turn` | Resolve the active combatant's turn; returns `ResolveTurnResponse`. |

Details:

- **Game codes**: `ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ"` (letters only; `I` and `O`
  omitted to avoid visual ambiguity), 6 chars, up to 5 collision retries against existing DOs.
- **`gm_user_id`** = `uuid.uuid4().hex[:10]`.
- **CORS** allows `http://localhost:4321`, `http://127.0.0.1:4321`, `http://localhost:3000`,
  `http://127.0.0.1:3000`.
- **Authorization**: `resolve-turn` requires the caller to be a session **member**; a monster/NPC
  turn is GM-only; a PC turn requires ownership / control (or GM with no owner / shared claim).
  `unclaim` requires the caller to be a member.
- All responses strip `invite_code`.
- `_normalize_game_id` uppercases and trims every incoming `game_id`.

### 6.2 Astro proxy routes (server-side, `prerender = false`)

These are the **browser-facing** endpoints. The client never talks to the rules engine directly for
HTTP; it goes through these routes, which forward via the `RULES_ENGINE` service binding (or an
HTTP fallback URL for local dev).

- **`/apis/turn`** (`astro-app/src/pages/apis/turn.ts`)
  - `GET /apis/turn?game_id=<id>&user_id=<id>` → proxies `GET /games/{id}`, adding `ws_url`.
    With no `game_id` → returns `{ok, mode, target}` diagnostics (binding vs HTTP).
  - `POST /apis/turn` with `TurnActionPayload.action`:
    - `create` → `POST /games`
    - `join` → `POST /games/{id}/join`
    - `roster` \| `sync_roster` → `POST /games/{id}/roster` (with a `PUT /state` fallback when the
      upstream returns 404/405)
    - `unclaim` \| `release` → `POST /games/{id}/unclaim` (with a `PUT /state` fallback)
    - `narrative` → `POST /games/{id}/narrative`
    - anything else (default) → `POST /games/{id}/resolve-turn`
  - All responses are enriched with `ws_url` from `buildWebSocketUrl`.

- **`/apis/narrate`** (`astro-app/src/pages/apis/narrate.ts`)
  - `POST /apis/narrate` — the **AI Dungeon Master**. Fetches stored game context via
    `GET /games/{id}`, filters combatants to the roster selection, builds a prompt from
    scenario/round/status/cues/story-so-far/events, calls OpenRouter chat completions, then persists
    the result via `POST /games/{id}/narrative`.
  - Requires `OPENROUTER_API_KEY` (returns `500` if missing).
  - Models list: `nvidia/nemotron-3-ultra-550b-a55b:free`, `google/gemma-4-26b-a4b-it:free`,
    `openrouter/free`; `max_tokens: 300`; `reasoning.enabled: false`;
    `chat_template_kwargs.enable_thinking: false`.

**WebSocket URL construction** (`buildWebSocketUrl`): prefers `PUBLIC_RULES_WS_URL`/`RULES_WS_URL`
(e.g. `wss://saga-time-rules.beetlskillsapi.workers.dev`), else the API fallback URL origin, else
the current page host; path is always `/ws?game_id=<GAME_ID>`.

## 7. WebSocket Protocol

- **Connect**: `GET <rules-worker>/ws?game_id=<GAME_ID>` with `Upgrade: websocket`.
  `entry.py` names the Durable Object by `game_id` and forwards the upgrade.
- **Accept (Durable Object `on_fetch`)**: requires the WebSocket upgrade header, otherwise `426`.
  Uses a `WebSocketPair`, `self.ctx.acceptWebSocket(server)` (hibernation-friendly), immediately
  sends the current state as a `state_sync` frame, and returns `101` with the client socket.
- **Server → client frame** (`_build_sync_payload`):

  ```json
  {
    "type": "state_sync",
    "game_id": "ABC123",
    "state": { ...StoredGameState... },
    "claimed_pcs": [ ... ],
    "active_npcs": [ ... ],
    "narrative": "…",
    "narrative_entries": [ "…" ]
  }
  ```

- **Client → server frames** (`webSocketMessage`):
  - `{ "type": "sync", "game_id": "ABC123" }` → re-broadcast current state to all sockets.
  - `{ "type": "roster_update", "game_id": "ABC123", ... }` → re-broadcast current state.
  Both trigger `broadcast_state()` to every hibernated socket on that object.
- **Client handling** (`combatSession.ts`): on `state_sync`/`roster_update`, it applies the stored
  state (unless a request/narration is in flight), updates specs/states, re-renders controls, and
  updates the story panel.

## 8. Real-Time Sync, Reconnect & Hibernation

- **Roster sync**: Every create/join/claim/unclaim path dispatches a DOM `rpg:roster-broadcast`
  event; `combatSession.ts` sends a `roster_update` frame (or queues it until the socket opens).
  The same change is persisted over `POST /apis/turn` (`action: "roster"`), so a reconnect always
  re-reads authoritative state.
- **Story sync**: Narration is persisted server-side (`POST /games/{id}/narrative`) and broadcast
  via the same `state_sync` frame, so all participants converge on one shared story.
- **Reconnect / refocus**: `visibilitychange` (becoming visible) and window `focus` call
  `triggerEventSync()` → sends `{type:"sync"}` if the socket is open, else falls back to
  `GET /apis/turn` (`loadExistingEncounter`).
- **Hibernation**: The Durable Object uses `acceptWebSocket` + the `webSocketMessage` /
  `webSocketClose` / `webSocketError` handlers, so it may hibernate while keeping sockets alive and
  resumes on the next message.
- **Expiry (TTL)**: `GameSession.DEFAULT_TTL_SECONDS = 3600`. Each `save_state` schedules an alarm;
  `alarm()` deletes the alarm and all storage, expiring the session.
- **Teardown**: `beforeunload` closes the socket; `closeSessionSocket()` nulls handlers before
  `close()`.

## 9. Client Runtime

### 9.1 Controllers

- **`gameSession.ts`** — the session/identity/roster controller (`createGameSessionController`,
  `getGameSessionController`, `initGameSession`, `initGameApp`). Owns: mode (`gm`|`player`),
  `gameId`, `gmUserId`, `actorUserId`, `claimedPCs`/`activeNPCs`/`availablePCs`/`availableNPCs`,
  `removedCombatantIds`; role computation; claim-section visibility; top-header sync.
- **`combatSession.ts`** — the combat loop (`initCombatSession`). Owns: round/`maxRounds`,
  `turnIndex`, `turnOrderIds`, `specs`, `states`, `narrativeEntries`, the WebSocket lifecycle,
  `createNewEncounter`, `loadExistingEncounter`, `ensureSessionMember`, `updateNarrative`,
  the `#resolve-btn` handler, and `visibilitychange`/`focus`/`beforeunload` hooks.

### 9.2 DOM events (cross-component sync)

| Event | Dispatched by | Key `detail` fields |
| --- | --- | --- |
| `rpg:roster-updated` | `gameSession.ts` (roster changes) | `gameId, claimed_pcs, active_npcs, claimedPCs, activeNPCs, specs` |
| `rpg:roster-broadcast` | `gameSession.ts` | `gameId, claimed_pcs, active_npcs, specs` |
| `rpg:session-state` | `gameSession.ts` (`notifySessionState`) | `status, specs, states, claimed_pcs, active_npcs, role, mode, gameId, actorUserId` |
| `rpg:role-changed` | `gameSession.ts` (`syncTopSectionsUI`) | `role, roleName, mode, gameId, gmUserId, actorUserId, isGameMaster, claimSectionRevealed` |

### 9.3 Storage & URL

- `sessionStorage["dnd_actor_<GAME_ID>"]` — this browser's actor identity for a given game.
- URL query `?game_session=<GAME_ID>` (legacy `?game=` also read) — deep link / invite. Set via
  `setUrlGameParam` (`game_session`), cleared on leaving a session. `popstate` re-reads it.

### 9.4 Key DOM ids (grounded)

- Header: `#mode-gm-radio`, `#mode-player-radio`, `#top-hint-text`, `#gm-controls-row`,
  `#scenario-select`, `#create-game-btn`, `#player-controls-row`, `#top-game-id-input`,
  `#join-mode-btn`, `#session-taglines-row`, `#tagline-role`, `#tagline-game-id`,
  `#tagline-encounter`, `#top-session-message`.
- Claim section (inline in `index.astro`): `#claim-characters-section`, `#tab-pc`, `#tab-npc`,
  `#panel-pc`, `#pc-claimed-list`, `#pc-select`, `#pc-add-btn`, `#panel-npc`, `#npc-claimed-list`,
  `#npc-select`, `#npc-add-btn`, `#npc-picker-controls`.
- Turn: `#take-turn-card`, `#status-bar`, `#turn-state-badge`, `#next-turn-banner`,
  `#action-select`, `#target-select`, `#turn-cue-title`, `#turn-cue-input`, `#turn-effect-box`,
  `#resolve-btn`, `#reset-btn`, `#refresh-btn`.
- Tabs/log: `#tab-combat-btn`, `#tab-log-btn`, `#panel-combat`, `#panel-log`, `#combatants-list`,
  `#events-log`.
- Story: `#story-sync-caption`, `#narrative-box`. Workspace: `#workspace-grid`.

## 10. Rules Mechanics (`rules_engine/src/starter.py`)

- **Enums**: `RollMode` (`NORMAL | ADVANTAGE | DISADVANTAGE`), `Ability`
  (`STR|DEX|CON|INT|WIS|CHA`), `DamageType` (`SLASHING|PIERCING|FIRE|POISON|COLD|BLUDGEONING`).
- **Dice**: `DiceRoller.roll_dice(sides, count, modifier)`, `roll_d20(modifier, mode)`;
  `is_crit` on natural 20, `is_fumble` on natural 1.
- **Ability modifier**: `(score - 10) // 2`. Player proficiency bonus: `2 + (level-1)//4`.
- **Creatures**: `Creature` (HP, base AC, ability scores, proficiency bonus, resistances,
  conditions, initiative), `PlayerCharacter` (class, level, saving-throw modifier), `Monster`,
  and `Object` (structurally `IDamageable`).
- **Damage**: `take_damage()` halves damage for resisted types; `heal()`;
  `roll_initiative()` = `1d20 + DEX mod`.
- **Conditions** (pipeline hooks): `PoisonedCondition` (disadvantage on outgoing attacks),
  `DodgingCondition` (disadvantage on incoming attacks), `BurningCondition` (fire DoT at turn start).
  `resolve_outgoing_attack_mode()` combines advantage + disadvantage → normal.
- **Attacks**: `WeaponAttack` / `SpellAttack` (extend `AttackAction`); `execute()` rolls d20 vs AC,
  doubles damage dice on a crit, applies conditions on hit.
- **Encounter (round-robin state machine)**: `CombatEncounter(combatants, action_map, max_rounds)`
  with `start_encounter()` (rolls initiative, sorts descending), `_advance_turn_pointer()`
  (increments `turn_index`; wraps and increments `round_number` at the end of the order),
  `resolve_turn(action_index, target_index)` (resolves exactly one actor's turn), and
  `_check_status()` → `VICTORY` (no living monsters) / `DEFEAT` (no living players) /
  `MAX_ROUNDS` (round cap reached) / `IN_PROGRESS`.
- `rules_api.py::resolve-turn` hydrates `Creature`/`AttackAction` objects from the stored state,
  restores `round_number`/`turn_index`/`initiative_rolled`/`turn_order`, enforces turn ownership,
  resolves one turn, persists the updated state, and returns `ResolveTurnResponse`
  (`events, acted, hit, damage_dealt, target_defeated, round_number, max_rounds, turn_index,
  turn_order_ids, status, combatants[]`).

## 11. Scenarios (`astro-app/src/data/scenarios/`)

`EncounterScenario = { id, title, description?, maxRounds?, combatants: CombatantSpec[] }`.
`getScenarios()` discovers every `./*.ts` (excluding `index.ts`) via `import.meta.glob({eager:true})`
and reads its `scenario` (or `default`) export.

| File | `id` | Combatants |
| --- | --- | --- |
| `goblin-ambush.ts` | `goblin-ambush` | `pc-1` Kael (Fighter L2), `mob-1` Goblin Scout A, `mob-2` Goblin Scout B |
| `ember-forge-raiders.ts` | `ember-forge-raiders` | `pc-1` Talia (Ranger L3, `allow_takeover`), `pc-2` Orin (Sorcerer L3, `allow_takeover`), `mob-1` Cinder Brute |
| `harbor-ambush.ts` | `harbor-ambush` | `pc-1` Rowan (Fighter L2, `allow_takeover`), `pc-2` Sora (Mage L2, `allow_takeover`), `mob-1` Dock Cutthroat, `mob-2` Tide Hulker |
| `ruined-watchtower.ts` | `ruined-watchtower` | `pc-1` Bram (Fighter L2, `allow_takeover`), `pc-2` Lyra (Wizard L2, `allow_takeover`), `mob-1` Bog Lurker, `mob-2` Spore Viper |
| `sunken-shrine.ts` | `sunken-shrine` | `pc-1` Kael (Fighter L2), `pc-2` Lyra (Wizard L2), `mob-1` Moss-Clad Sentinel, `mob-2` Bog Lurker |

Client-side initiative is rolled in `createNewEncounter` (`combatSession.ts`):
`d20 + DEX modifier` per combatant, then sorted descending into `turn_order_ids`.

## 12. Gaps & Mismatches

These are divergences between the code as written and the intended behavior. They are recorded
here (no working code was changed):

1. **`invite_code` is dead.** `rules_api.py` sets `invite_code = None` on create and strips it from
   every response; `GameSession.init_session`/`sync_roster`/`unclaim`/`join` all clear it, and
   `join` is always called with `""`. Consequence: joining is by **Game ID** only (the Durable
   Object name). The *concept* of an invite code exists in the type model but is never used.
2. **Legacy demos `game1.py` / `game2.py` are broken.** Both call `encounter.run(max_rounds=...)`,
   but `CombatEncounter` defines no `run()` (only `start_encounter`/`resolve_turn`). They also
   construct `PlayerCharacter(...)`/`Monster(...)` **without** the required `entity_id` argument,
   and import via the package path `rules_engine.src.starter` while the Worker imports flat
   (`from starter import ...`). These files are not referenced by the Worker and appear to be stale
   scratch scripts.
3. **`ClaimCharactersPanel.astro` is orphaned.** The component is not imported by `index.astro`;
   `index.astro` instead renders its own inline `#claim-characters-section` wired through
   `gameSession.ts`. `combatSession.ts` still queries the component's ids
   (`#add-claim-row-btn`, `#claim-rows-container`, `#join-status`), which therefore resolve to
   `null`, so `combatClaimPanel.ts`'s row UI (`renderClaimRows`, `bindAddRowButton`) is inert on
   the real page. Two parallel claim UIs exist; only the inline one is live.
4. **Asset tree in the previous `ASSETS.md` was aspirational.** No `public/assets/` hierarchy
   (`characters/`, `monsters-npcs/`, `scenes/`, `conditions/`, `ui/`, `audio/`) exists. The only
   shipped art is `public/sprites/combatants/*.svg`. (Corrected in the refreshed `ASSETS.md`.)
5. **`.design/` mockups are Tailwind-CDN references, not the product UI.** They use Tailwind CDN +
   Google Fonts / Material Symbols; the shipped app uses `src/styles/global.css` (plain CSS, dark
   theme) and Astro components. `.design/` is not part of the build.
6. **`README.md` is boilerplate.** `astro-app/README.md` is the default Astro starter kit README
   (it references `npm`, which conflicts with this monorepo's `pnpm` convention in `AGENTS.md`).
7. **`SESSION` KV binding is declared but unused in code.** `astro-app/wrangler.jsonc` binds
   `SESSION`, but no `astro-app` source reads it; all session state lives in the Durable Object.
8. **`GET /games/{game_id}` accepts but does not use `user_id`.** The parameter is accepted for
   forward-compatibility (the client passes it) but the handler ignores it.
9. **Role terminology is split.** Product language is **Host / Guest / Player**; code uses GM mode
   (`mode: "gm"`, "Game Master" radio) plus the derived `EffectiveRole` strings. The mapping is:
   Host ⇄ Game Master, Guest/Player ⇄ Player mode. This is consistent but has two vocabularies.
10. **`game1.py`/`game2.py` aside, `starter.py::CombatEncounter` starts `round_number` at 0 in its
    constructor** and sets it to 1 in `start_encounter()`. `rules_api.py::resolve-turn` overrides
    `round_number` from the stored state before resolving, so the stored value (starts at 1) wins.

## 13. Config, Bindings & Deploy

**`astro-app/wrangler.jsonc` (`saga-time`)**
- `main`: `@astrojs/cloudflare/entrypoints/server`; `compatibility_flags: ["nodejs_compat"]`.
- `assets.directory`: `./dist/client`, binding `ASSETS`.
- `services`: `RULES_ENGINE` → `saga-time-rules`.
- `routes`: `dnd.singbaobao.com` (custom domain).
- `kv_namespaces`: `SESSION` = `61aa967f45fd4bea86cc861d55f6abc6`.
- `vars`: `PUBLIC_RULES_WS_URL = "wss://saga-time-rules.beetlskillsapi.workers.dev"`.
- Env read by routes: `RULES_ENGINE`, `RULES_API_URL`, `PUBLIC_RULES_API_URL`,
  `PUBLIC_RULES_WS_URL`, `RULES_WS_URL`, `OPENROUTER_API_KEY`.
- Scripts (`package.json`): `dev`, `build`, `preview`, `astro`. Node `>=22.23.4`.

**`rules_engine/wrangler.jsonc` (`saga-time-rules`)**
- `main`: `src/entry.py`; `compatibility_flags: ["python_workers"]`.
- `durable_objects.bindings`: `GAME_SESSIONS` → class `GameSession`.
- `migrations`: tag `v2`, `new_sqlite_classes: ["GameSession"]`.
- `pyproject.toml`: `name = "saga-time-rules"`, `requires-python = ">=3.12"`, dep `fastapi`,
  dev group `workers-py`.

**Deploy**: `.github/workflows/deploy-rules-engine.yml` runs on push to `main`, `working-directory:
rules_engine`, using `astral-sh/setup-uv@v5` then `uv sync` +
`uv run pywrangler deploy --name saga-time-rules`. (The Astro worker is deployed separately via its
own tooling.) Secrets used: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.

## 14. Verification

After any change touching rosters, combat, or narration:
1. `astro-app`: `pnpm --filter saga-time build` (Astro/type checks) and `astro check` where available.
2. `rules_engine`: `uv sync` then `uv run pywrangler deploy --dry-run` (or `pywrangler dev`) to
   validate imports and the Durable Object migration.
3. Exercise: create a game → join from a second browser → claim → unclaim → resolve a turn →
   confirm both `state_sync` broadcasts (roster + story) land on all sockets, including after a
   tab refocus (reconnect) and after DO hibernation.

Note remaining assumptions: OpenRouter availability/model list, and that the platform's Python
Worker runtime supports the FastAPI/Pydantic versions resolved by `uv`.
