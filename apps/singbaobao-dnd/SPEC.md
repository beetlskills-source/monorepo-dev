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
│       │   ├── index.astro            # main page shell (compact bar + Full Log modal)
│       │   └── apis/{turn.ts, narrate.ts}
│       ├── components/
│       │   ├── TopSessionHeader.astro
│       │   ├── TakeTurnCard.astro
│       │   └── StoryPanel.astro
│       ├── scripts/
│       │   ├── sessionStore.ts        # central session-state store/dispatcher (single source of truth)
│       │   ├── gameSession.ts         # session/identity/roster controller (DOM rendering)
│       │   ├── combatSession.ts       # combat loop + WebSocket lifecycle + payload normalization
│       │   ├── combatantSprites.ts    # sprite + lore maps
│       │   ├── combatantModal.ts      # character detail modal + initiative-roll modal
│       │   └── combatTurnEffects.ts   # sprite/turn animations + "Old Sage" floater
│       ├── data/scenarios/*.ts        # EncounterScenario definitions
│       └── styles/global.css
└── rules_engine/                      # Worker: saga-time-rules (Python/FastAPI)
    ├── wrangler.jsonc                 # name, main src/entry.py, DO binding + migration v2
    ├── pyproject.toml                 # name saga-time-rules, requires-python >=3.12
    └── src/
        ├── entry.py                   # WorkerEntrypoint + WS routing
        ├── game_session.py            # GameSession Durable Object (persistence + broadcast)
        ├── rules_api.py               # FastAPI app (all HTTP routes → state-save + broadcast)
        └── starter.py                 # pure D&D round/turn rules + CombatEncounter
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
| `encounter_id` | `string \| null` | Selected adventure/encounter id (e.g. `"harbor-ambush"`); drives the top-banner label. |
| `encounter_name` | `string \| null` | Human-readable selected encounter name (e.g. `"Harbor Ambush"`); the **single source** for `#tagline-encounter` (see §9.4). |
| `encounter_level` | `int \| null` | Selected encounter level, parsed from the scenario title (e.g. `Lvl 2` → `2`). |
| `gm_user_id` | `string \| null` | Host identity (10-char hex). |
| `members` | `Record<user_id, {display_name, role, combatant_ids}>` | Session membership. |
| `narrative_entries` | `string[]` | Append-only story chunks (normalized, de-duplicated adjacent). |
| `narrative` | `string` | `"\n\n".join(narrative_entries)`. |
| `last_action` | `{type, actorUserId, summary, at} \| null` | Metadata for the most recent state-mutating action (see §6.3). |
| `last_turn` | `{roundNumber, turnIndex, status, events, at} \| null` | Metadata for the most recently resolved turn. |

`CombatantInput` fields: `id, name, role` (`"player" | "monster" | "npc" | "enemy"`), `owner_user_id`,
`controllers[]`, `allow_takeover`, `co_control`, `character_class`, `level`, `max_hp`, `current_hp`,
`base_ac`, `speed`, `ability_scores{STR,DEX,CON,INT,WIS,CHA}`, `proficient_abilities[]`,
`resistances[]`, `conditions[]`, `initiative`, `actions[]`.

**Enemy-role grouping.** The non-player roles `"monster" | "npc" | "enemy"` are treated as one
**enemy** bucket everywhere (target selection, ownership, `active_npcs`). The shared constant
`ENEMY_ROLES = ("monster", "npc", "enemy")` lives in `rules_api.py` and `game_session.py`; the
client mirrors it in `isEnemyRole()` (`gameSession.ts`, `combatSession.ts`). Explicit roster
membership takes precedence over a stale role: `claimed_pcs` means player side, while
`active_npcs` means GM-controlled enemy side. A claimed PC is therefore normalized to role
`"player"` even if an older stored combatant still says `"monster"`/`"npc"`/`"enemy"`.


`ActionInput`: `kind` (`"weapon" | "spell"`), `name`, `ability`, `damage_dice` (e.g. `[1,8]`),
`damage_type`, `proficient`, `applies_condition?`.

`ConditionInput`: `type` (`Poisoned | Dodging | Burning`), `duration_rounds`, `damage_dice`.

## 6. HTTP API

### 6.1 Rules engine (`rules_engine/src/rules_api.py`) — canonical endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Liveness → `{"status":"ok"}`. |
| `POST` | `/games` | Create a game. Generates a 6-char `game_id`, mints `gm_user_id`. Body is an optional `StoredGameState` initial state. Returns `CreateGameResponse`. |
| `GET` | `/games/{game_id}` | Read public state (adds `narrative`/`narrative_entries`). |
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
- **Authorization**: `resolve-turn` requires the caller to be a session **member**. The active
  encounter is limited to the union of `claimed_pcs` and `active_npcs`, ordered by the persisted
  initiative order. The API and client both walk forward from `turn_index` to the next living
  combatant in that selected order. A claimed PC is player-side regardless of a stale `role`;
  `owner_user_id` / `controllers` (including roster `claimedBy`) authorize that PC, with the same
  GM empty-owner / shared-claim exception in the UI and API. An `active_npcs` combatant is
  GM-controlled. This keeps the turn banner and **Run** authorization on the same active combatant.
  `unclaim` requires the caller to be a member.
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

### 6.3 Action metadata (single mutation choke point)

Every state-mutating action stamps `last_action` (and `resolve-turn`, additionally, `last_turn`)
**before** persisting, so all clients can react to resolved actions (claim, join, unclaim,
resolve-turn, narrative) without diffing payloads:

- `rules_api.py::_stamp_action(session, action_type, actor_user_id, summary)` writes
  `last_action = {type, actorUserId, summary, at}`. It is called from `create_game` (`"create"`),
  `sync_game_roster` (`"roster"`), `put_game_state` (`"state"`), `unclaim_character` (`"unclaim"`),
  and `resolve_turn` (`"resolve-turn"`). `resolve_turn` also writes
  `last_turn = {roundNumber, turnIndex, status, events, at}`.
- `game_session.py::last_action_meta(...)` performs the same stamping for the WebSocket mutation
  paths (`sync_roster`, `append_narrative`, `init_session` = `"create"`, `unclaim_combatant`,
  `join_session`).
- Both are persisted through the single `GameSession.save_state(state, ttl_seconds, broadcast)`
  choke point and surfaced top-level in every `state_sync` frame (see §7).
- **Encounter/adventure metadata** (`encounter_id`, `encounter_name`, `encounter_level`) is part of
  the same `state` object and therefore flows through the identical choke point: on game creation the
  whole initial state (including the Host's selected encounter) is stored via
  `init_session`/`POST /games`, returned in `CreateGameResponse` and `JoinGameResponse`, and echoed
  in every `state_sync` frame. Guests/Players therefore receive the Host's selected encounter on
  join with no extra plumbing (see §9.4 for the top-banner single-writer rule).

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
    "narrative_entries": [ "…" ],
    "last_action": { "type": "roster", "actorUserId": "…", "summary": "…", "at": 1733 }
  }
  ```

  `last_action` and `last_turn` (see §6.3) are forwarded top-level so clients can react to the most
  recent resolved action without diffing `state`.

- **Client → server frames** (`webSocketMessage`):
  - `{ "type": "sync", "game_id": "ABC123" }` → re-broadcast current state to all sockets.
  - `{ "type": "roster_update", "game_id": "ABC123", ... }` → mutate server roster via
    `sync_roster(...)` (which persists and stamps `last_action`), then broadcast.
  - `{ "type": "run_narration", "game_id": "ABC123", "narration_id": "…", "icon": "…",
    "badge_text": "…", "style_class": "…", "sub_text": "…" }` → **pure relay** (no state mutation,
    no storage write). `game_session.py::broadcast_run_narration` forwards the frame verbatim to
    every socket on the object so the animated "Old sage" textbox (`#ai-churn-floater`) appears on
    every party client, not just the client that pressed **Run**. Clients de-duplicate on
    `narration_id` (`combatSession.ts::lastNarrationId`) so a retransmitted frame — or the sender's
    own echo — never restarts an in-flight animation.
  All of `sync` / `roster_update` trigger `broadcast_state()` to every hibernated socket on that
  object; `run_narration` relays the cue frame instead of a state snapshot.
- **Client handling** (`combatSession.ts`): on `state_sync`/`roster_update`, it applies the stored
  state (unless a request/narration is in flight, in which case the frame is buffered and replayed by
  `flushPendingStateSync()`), updates specs/states, forwards the normalized snapshot into the central
  store (`sessionStore.ts::applySessionState` via `notifySessionState`), and updates the story panel.

## 8. Real-Time Sync, Reconnect & Hibernation

- **Roster sync**: Every create/join/claim/unclaim path dispatches a DOM `rpg:roster-broadcast`
  event; `combatSession.ts` sends a `roster_update` frame (or queues it until the socket opens).
  The same change is persisted over `POST /apis/turn` (`action: "roster"`), so a reconnect always
  re-reads authoritative state.
- **Story sync**: Narration is persisted server-side (`POST /games/{id}/narrative`) and broadcast
  via the same `state_sync` frame, so all participants converge on one shared story.
- **Narration-cue sync ("Run" textbox)**: When a client resolves a turn (`#resolve-btn`) it computes
  the visual cue (`combatSession.ts::buildRunNarrationPayload`), shows the "Old sage" floater
  locally, and relays the identical cue as a `run_narration` frame (`broadcastRunNarration`). The
  Durable Object (`game_session.py::broadcast_run_narration`) fans it out to every socket, so all
  party clients animate the textbox together. De-duplication on `narration_id` keeps the sender's
  echo and any retransmit from restarting an in-flight animation.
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

- **`sessionStore.ts`** — the **single source of truth** for normalized client state. It owns the
  `SessionStateSnapshot`, exposes `getSessionState()` / `subscribeSessionState(listener)`, and
  funnels every update through `applySessionState(patch)` (which normalizes `claimed_pcs` /
  `active_npcs` / `narrative_entries` / `turn_order_ids` and, notably, **ignores stale module-local
  overwrites** because callers pass explicit patches). It also re-emits the legacy
  `rpg:session-state` CustomEvent so existing panels keep working, and `resetSessionState()` clears
  state on lobby return.
- **`gameSession.ts`** — the session/identity/**roster DOM renderer** (`createGameSessionController`,
  `getGameSessionController`, `initGameSession`, `initGameApp`). Owns: mode (`gm`|`player`),
  `gameId`, `gmUserId`, `actorUserId`, `claimedPCs`/`activeNPCs`/`availablePCs`/`availableNPCs`,
  `removedCombatantIds`; role computation; claim-section rendering; top-header sync. It **subscribes**
  to the store via `subscribeSessionState(...)` (no longer listens to the raw window event) and
  publishes state through `notifySessionState` → `applySessionState`.
- **`combatSession.ts`** — the combat loop (`initCombatSession`) + **WebSocket lifecycle & payload
  normalization**. Owns: round/`maxRounds`, `turnIndex`, `turnOrderIds`, `specs`, `states`,
  `narrativeEntries`, the WebSocket (`ws.onmessage`), the deferred-frame buffer
  (`pendingStateSync` + `flushPendingStateSync`), `createNewEncounter`, `loadExistingEncounter`,
  `ensureSessionMember`, `updateNarrative`, the `#resolve-btn` handler, and
  `visibilitychange`/`focus`/`beforeunload` hooks. Incoming frames are normalized and forwarded into
  the store; it does not render the roster DOM itself.
- **`combatantModal.ts`** — the **reusable overlay controllers**. `createCharacterDetailModal()`
  builds the single `#character-detail-modal` (full SVG portrait, name, role/type, bio, vital stats,
  ability scores, actions/traits) and exposes `open(spec)`; `createInitiativeRollModal()` builds the
  single `#initiative-roll-modal` and exposes `open(result: InitiativeRollResult)` for the animated
  `1d20 + DEX` reveal. `combatSession.ts` owns the two singletons and opens them from delegated
  click/keydown handlers (see §9.2).

### 9.2 DOM events (cross-component sync)

| Event | Dispatched by | Key `detail` fields |
| --- | --- | --- |
| `rpg:roster-updated` | `gameSession.ts` (roster changes) | `gameId, claimed_pcs, active_npcs, claimedPCs, activeNPCs, specs` |
| `rpg:roster-broadcast` | `gameSession.ts` | `gameId, claimed_pcs, active_npcs, specs` |
| `rpg:session-state` | `sessionStore.ts` (`applySessionState`; re-emitted from the central store) | full `SessionStateSnapshot` (`status, specs, states, claimed_pcs, active_npcs, encounter_id, encounter_name, encounter_level, last_action, last_turn, role, mode, gameId, actorUserId, round_number, turn_index, …`) |
| `rpg:initiative-roll` | `gameSession.ts` (`emitInitiativeRoll`, on PC/NPC add/claim) | `InitiativeRollResult` = `{ name, spriteUrl, d20, dexMod, total, slotIndex, totalCount }` — consumed by `combatSession.ts` to open the animated initiative modal |

> Panels may either `subscribeSessionState(listener)` (preferred) or keep listening to the
> re-emitted `rpg:session-state` window event — both deliver the same normalized snapshot.

### 9.3 Storage & URL

- `sessionStorage["dnd_actor_<GAME_ID>"]` — this browser's actor identity for a given game.
- URL query `?game_session=<GAME_ID>` (legacy `?game=` also read) — deep link / invite. Set via
  `setUrlGameParam` (`game_session`), cleared on leaving a session. `popstate` re-reads it.

### 9.4 Key DOM ids (grounded)

- Header: `#mode-gm-radio`, `#mode-player-radio`, `#top-hint-text`, `#gm-controls-row`,
  `#scenario-select`, `#create-game-btn`, `#player-controls-row`, `#top-game-id-input`,
  `#join-mode-btn`, `#session-taglines-row`, `#tagline-role`, `#tagline-game-id`,
  `#tagline-encounter`, `#top-session-message`.
- Compact/collapsible layout bar (immediately below the header card, i.e. below its Characters
  sub-section): `#compact-layout-bar`
  (also the mobile swipe target), laid out left-to-right as `#full-log-btn` (far left, opens the Full
  Log modal), `#party-hp-strip` (centered), and `#toggle-top-sections` (far right; its `aria-expanded` /
  `aria-controls` reflect the collapsed state). `#party-hp-strip` holds the read-only circular-icon
  character pills shown only while the top/claim sections are collapsed (see §9.5 item 6). The entire
  bar starts hidden (`is-hidden`) and only appears once a session exists — the Host clicks **Create
  Game** or a Player joins with a Game ID — so the `Full Log` button and the `Expand/Collapse panels`
  control never render on the pre-session landing view.
- Characters sub-section (a lower sub-section **inside** the `TopSessionHeader.astro` header card,
  not `index.astro`; it has no section heading — the tab list is the only header): 
  `#claim-characters-section`, `#tab-pc`, `#tab-npc`, `#panel-pc`, `#pc-claimed-list`, `#pc-select`,
  `#pc-add-btn`, `#panel-npc`, `#npc-claimed-list`, `#npc-select`, `#npc-add-btn`,
  `#npc-picker-controls`, and `#npc-gm-note`. The `Player` / `Non-Player` controls are real semantic
  tabs (`role="tablist"` → `role="tab"` with `aria-selected`/`aria-controls`/roving `tabindex`, and
  `role="tabpanel"` panels; `combatSession`/`gameSession.ts::setActiveTab` + `handleTabKeydown` drive
  active/inactive styling and Arrow/Home/End keyboard switching). The NPC tab button is labeled
  `"Non-Player"`; the GM-only note (`Non-player characters can only be controlled by Game Master`) is
  inside `#panel-npc`. Both `#pc-add-btn` and `#npc-add-btn` are labeled `"Add"`, sit inline on the
  right of their select inside a `.claim-picker-row` flex row (the `.claim-picker-controls` wrapper is
  a column), and inherit the base `global.css` `button` styling — the same background/border/hover/
  text colour as `#create-game-btn`. Full pills are sorted by initiative and carry
  `.claimed-character-chip-icon` (sprite badge with `data-char-info-id`), `.claimed-character-name`,
  `.claimed-character-hp` (`cur/max`, e.g. `12/18`), and a `data-character-id` on the chip itself.
- Turn: `#take-turn-card`, `#status-bar`, `#turn-state-badge` (hosts the single unified turn banner —
  `.turn-banner-inner` / `.turn-banner-text` / `.turn-banner-head` / `.turn-control-badge` /
  `.turn-banner-meta`), `#action-select`, `#target-select`, `#turn-cue-title`, `#turn-cue-input`,
  `#turn-effect-box`, `#resolve-btn`. New Encounter and Refresh State controls are not in this card.
- Modals (single instances): `#character-detail-modal` (Character Info) and `#initiative-roll-modal`
  (animated `1d20 + DEX` reveal), both owned by `combatSession.ts`. `#full-log-modal` (backdrop
  `.full-log-backdrop`, card `.full-log-card`, close `#full-log-close`, title `.full-log-title`, and
  the retained `#events-log` list) is defined in `index.astro` and opened from `#full-log-btn`.
- Story: `#story-sync-caption`, `#narrative-box`. Workspace: `#workspace-grid`.

**Single-writer rule for `#tagline-encounter`.** The top `"Role Play Game"` banner label is written
**only** by `TopSessionHeader.astro::syncTopHeaderUI`, which prefers the synced
`snap.encounterName` (from `sessionStore.ts`) and falls back to
`gameSession.ts::inferEncounterTitle(specs)` when no synced name exists. `gameSession.ts::syncTopSectionsUI`
no longer writes `#tagline-encounter` (it writes only `#tagline-role` and `#tagline-game-id`), removing
the previous double-writer that kept a Guest's banner stuck on a stale default.

### 9.5 UX features (implemented)

1. **Enhanced character pills + initiative-sorted order + animated roll modal.**
   Each claimed PC / active NPC pill renders a circular SVG sprite badge
   (`.claimed-character-chip-icon`) on the left, the character name, and current/max HP
   (`12/18`), keeping the `"×"` unclaim button on the right (owner or Host only). Pills are ordered by
   initiative (`sortEntriesByInitiative`): live `initiative` from `getSessionState().states` falling
   back to the spec, **descending**, with a deterministic tie-break (`name.localeCompare`, then
   `id.localeCompare`). On add/claim, `emitInitiativeRoll` dispatches `rpg:initiative-roll` and
   `combatSession.ts` opens `#initiative-roll-modal`, which animates the `1d20` and shows the exact
   breakdown (`1d20 (14) + DEX (+2) = Init 16`) plus the slot position. The modal **does not
   auto-dismiss on a timer** — it stays on screen until the user dismisses it by clicking (backdrop /
   dismiss control) or pressing Escape (see §9.5 item 4). Re-sorts and HP refresh happen automatically
   on every WebSocket `state_sync`.
2. **Character Info modal (clickable icons anywhere).** `#character-detail-modal` shows the full
   portrait, name, role/type (PC vs. Monster/NPC), description (from `getCharacterLoreBlurb`), vital
   stats (`HP cur/max`, AC, Speed, Initiative), ability scores/modifiers (STR, DEX, CON, INT, WIS,
   CHA), and actions/traits. A single delegated `document` click/keydown listener resolves
   `closest("[data-char-info-id], [data-combatant-id]")` → opens the modal, reading
   `dataset.charInfoId || dataset.combatantId`. This covers the full claim pills, the collapsed
   read-only icon pills, the roster sprites, and the `"Take Turn"` active-character icon. Delegation
   keeps working after re-render, and icon clicks never invoke claim removal.
3. **Auto-sync of the Host's selected adventure/encounter.** `encounter_id` / `encounter_name` /
   `encounter_level` are stored on the Durable Object session state on creation/selection and returned
   in `/join` + `state_sync` payloads; `sessionStore.ts` surfaces them and `TopSessionHeader.astro`
   (the sole `#tagline-encounter` writer) reflects the Host's encounter immediately on the Player's
   machine after **Join Game**, and stays synced across clients.
4. **Unified turn status banner.** The former two overlapping boxes (`"Your Turn Now: …"` and
   `"Next Up: …"`) are collapsed into a single banner inside `#turn-state-badge`
   (`combatSession.ts::syncTurnOwnershipVisual`), showing whose turn it is, their control badge
   (`Your turn` / `Held by <player>` / `Host Control`), and their `Init <N>`, updating live as turns
   advance. Styles live in `global.css` (`.turn-banner-*` / `.turn-control-*`); the orphaned
   `.next-turn-banner` rules were removed from `TakeTurnCard.astro`, `global.css`, and
   `combatTurnEffects.ts` (the injected inner rule is now `.turn-banner-inner`). The `"Your Turn Now"`
   heading (and its green `Your turn` badge) is shown **only** on the client that actually
   owns/controls the active combatant: `combatSession.ts::ownsOrControlsCombatant` requires the local
   actor to be the PC's `owner_user_id` / roster `claimedBy` or an explicit `controllers` entry
   (monster/NPC turns belong to the GM). A GM who is merely *permitted to take over* a player-owned PC
   still sees `"Active Turn: <Name>"` with a `Held by <player>` badge — never `"Your Turn Now"` —
   even though `allowedToAct` keeps the GM **Run** button enabled so takeover execution still works.
5. **Enemy/NPC gating derived from the live snapshot (fixes "Waiting for Enemy / NPC").** Whether the
   `"Take Turn"` section is ready is decided by `hasValidTargets` in `combatSession.ts`, computed from
   `activeStates = states.filter(isCombatantSelected)`. `isCombatantSelected` (`gameSession.ts`)
   resolves membership from the **live normalized snapshot** (`getSessionState().active_npcs` /
   `.claimed_pcs`) first, then the module-local roster as a fallback — so a refresh or an incoming
   `state_sync` immediately clears the waiting banner once an enemy/NPC is active, instead of relying
   on stale initial/cached flags. Enemy presence is matched by `isEnemyRole` over the shared
   `"monster" | "npc" | "enemy"` set (see §5), so no enemy role variant is dropped.
6. **Compact / collapsible top & second sections with a collapsed-only party pill strip.**
   `#compact-layout-bar` sits immediately below `#claim-characters-section` and is laid out
   left-to-right as `#full-log-btn`, `#party-hp-strip` (centered), and `#toggle-top-sections`
   (far right). `#party-hp-strip` is hidden while expanded and, when collapsed, shows read-only
   circular SVG icon + name + `cur/max` HP per selected combatant (no remove `"×"` control). The
   toggle's chevron icon points **up (`▴`) when expanded** (clicking collapses) and **down (`▾`)
   when collapsed** (clicking expands); `applyCollapsedState` writes the glyph and the
   `Collapse panels` / `Expand panels` label from the same `collapsed` flag. Icon clicks still open
   Character Info. Collapsing adds `.panels-collapsed` to `.app-shell`, which hides the header detail
   lines and claim section using CSS only so `"Take Turn"` and `"Old Sage says.."` move up. The state
   persists in `localStorage["dnd_panels_collapsed"]`; the toggle works on desktop and mobile, with
   swipe up/down on `#compact-layout-bar`. WebSocket listeners and `sessionStore.ts` subscriptions
   remain mounted; the strip refreshes on `rpg:session-state` / `rpg:roster-updated`. Initial-load and
   transition refinements: (a) the whole bar is hidden (`#compact-layout-bar.is-hidden`, synced from
   the snapshot `gameId` on `rpg:session-state`) until a session exists — Host **Create Game** or
   Player **Join Game** — so `Full Log` / `Expand panels` stay off the landing view; (b) on a fresh
   load with **no** session the top section always starts **expanded** (the persisted collapsed
   preference is only honored once a session exists), so the default **Game Master** radio shows the
   adventure selector immediately; (c) selecting the **Game Master** or **Player** role radio
   dispatches `rpg:expand-panels` (from `TopSessionHeader.astro`), which `index.astro` handles by
   calling `setCollapsed(false)`, so the adventure selector / Game ID input appear immediately without
   a separate **Expand panels** click; (d) **Create Game** / **Join Game** also call
   `gameSession.ts::revealClaimSection()`, which dispatches `rpg:expand-panels`, so the top section and
   `#claim-characters-section` are shown fully expanded (and the bottom bar appears) right after the
   session is established.
7. **Turn selection and authorization stay in sync (fixes the false monster-turn 403).** Previously,
   the client applied `turn_index` to only selected PCs/NPCs while the API applied it to every
   scenario combatant. Unclaimed PCs and inactive monsters therefore shifted the backend index, so
   the banner could show `"Your Turn Now: Lyra"` while the API was authorizing a different,
   GM-only monster. `resolve_turn` now hydrates only `claimed_pcs ∪ active_npcs`, preserving
   initiative order; both client and API walk from the same turn index to the next living entry.
   Explicit `claimed_pcs` membership overrides stale enemy `role` values and normalizes the PC to
   `"player"`; `active_npcs` defines GM-controlled enemies. The banner and Run gate use this same
   effective side, actor membership, `owner_user_id`, `controllers`, takeover flags, and GM rules.
   `state_sync`, `turn_order_ids`, `last_action`, and `last_turn` remain the synchronization source.
8. **Full Log modal (stats/log tabs removed).** The former bottom-left `Player Stats` / `NPC Stats` /
   `Full Log` tabs (and their `#stats-panels` / `#player-stats-list` / `#npc-stats-list` DOM) were
   removed — per-character stats are reachable by clicking a character sprite (Character Info,
   §9.5 item 2). The log now lives in `#full-log-modal`, opened from `#full-log-btn` on the far left
   of `#compact-layout-bar`, and closed via `#full-log-close`, a backdrop click, or Escape.
   `#events-log` is retained inside the modal and appended to by `combatSession.ts::appendEvents`;
   the modal is only shown/hidden (never unmounted), so log data and WebSocket listeners survive.
9. **Characters sub-section, tab labels and note.** The character roster/picker is a lower
   sub-section of the top header card (`TopSessionHeader.astro`) with no separate heading; the
   `Player` / `Non-Player` controls are accessible tabs (`role="tablist"`/`tab`/`tabpanel`,
   `aria-selected`, roving `tabindex`, arrow-key navigation) with matching active/inactive styling.
   The NPC tab is labeled `"Non-Player"` and the note
   `"Non-player characters can only be controlled by Game Master"` is inside its panel.
10. **Take Turn controls.** New Encounter and Refresh State buttons/listeners were removed from the
    Take Turn card; game creation, join, refocus, and WebSocket sync paths remain.
11. **Inline `"Add"` buttons.** `#pc-add-btn` and `#npc-add-btn` are both labeled `"Add"` and sit
    inline on the right of their select (`.claim-picker-row`, an `align-items: center` flex row)
    rather than on their own row; the picker label sits above the row inside `.claim-picker-controls`.
12. **Equal-height `"Take Turn"` / `"Old Sage says.."` cards.** `.workspace-grid` uses
    `align-items: stretch`; `#take-turn-card` is a flex column (`height: 100%`) with
    `.turn-outcome-wrap` / `.turn-effect-box` set to `flex: 1 1 auto; min-height: 0`, so the two cards
    in the same row share an equal height with internal scrolling instead of content-driven growth.
13. **Mobile pill alignment on wrap.** `.claimed-characters-list` and the collapsed `#party-hp-strip`
    use `align-items: center` + `align-content: flex-start` (with the existing consistent gaps) so a
    wrapped second row of character pills stays left-aligned with no vertical offset or overlap; a
    `@media (max-width: 640px)` rule additionally forces `justify-content: flex-start` on both
    containers and centers `.compact-layout-bar`'s wrapped controls.


## 10. Rules Mechanics (`rules_engine/src/starter.py`)

- **Enums**: `RollMode` (`NORMAL | ADVANTAGE | DISADVANTAGE`), `Ability`
  (`STR|DEX|CON|INT|WIS|CHA`), `DamageType` (`SLASHING|PIERCING|FIRE|POISON|COLD|BLUDGEONING`).
- **Dice**: `DiceRoller.roll_dice(sides, count, modifier)`, `roll_d20(modifier, mode)`;
  `is_crit` on natural 20, `is_fumble` on natural 1. **All faces are drawn from a cryptographic
  source** (see §10.1) — no seeded/`random`-module PRNG.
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

### 10.1 Randomness (cryptographically unbiased)

Dice must be unpredictable and evenly distributed, so **no** seeded or default PRNG is used on
either runtime:

- **`rules_engine` (Python).** `starter.py` imports `secrets` (not `random`). A module-level
  `_roll_face(sides)` returns `secrets.randbelow(max(1, sides)) + 1`; `DiceRoller.roll_dice` /
  `roll_d20` (NORMAL/ADVANTAGE/DISADVANTAGE) build every die from `_roll_face`, and
  `CombatEncounter.resolve_turn` picks a monster's target with `targets[secrets.randbelow(len(targets))]`.
  `secrets` draws from the OS CSPRNG and already samples without modulo bias.
- **`astro-app` (TypeScript).** `src/scripts/dice.ts` exposes `rollDie(sides)` / `rollD20()`. It
  draws a `Uint32Array` from `crypto.getRandomValues`, computes the largest unbiased multiple
  `limit = floor(2^32 / faces) * faces`, and **rejects** (rejection sampling) any value `>= limit`
  before returning `(value % faces) + 1` — this removes the modulo bias of a naive `% faces`.
  `gameSession.ts` (`emitInitiativeRoll`), `combatSession.ts` (`rollD20` in `createNewEncounter`),
  and `combatantModal.ts` (the animated `1d20` ticker) all consume this helper. A non-secure-context
  fallback to `Math.random` is retained only so gameplay still works where `crypto` is unavailable.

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

Divergences between the code and the intended behavior are recorded here. The refactor resolved the
former items 1–3 and the Goal-4 roster-scoping bug; remaining items are unchanged. (Resolved items
are kept as **Resolved** notes for traceability.)

1. **Resolved — `invite_code` removed.** Joining is by **Game ID** only (the Durable Object name).
   The dead `invite_code` field was deleted from the state model, the create/join/roster/unclaim
   paths, and all API responses; only `game_code`/`game_id` remain.
2. **Resolved — legacy demos deleted.** `game1.py` / `game2.py` (which called a non-existent
   `CombatEncounter.run()` and constructed characters without `entity_id`) were removed. The
   `rules_engine/src/` tree now contains only `entry.py`, `game_session.py`, `rules_api.py`,
   `starter.py`.
3. **Resolved — orphaned claim-row UI deleted.** `ClaimCharactersPanel.astro` and
   `combatClaimPanel.ts` (whose queried ids `#add-claim-row-btn`, `#claim-rows-container`,
   `#join-status` resolved to `null`) were removed, along with their dead CSS. Only the
   `#claim-characters-section` remains — its markup now lives in `TopSessionHeader.astro` (as a lower
   sub-section of the header) and is populated by `gameSession.ts`.
4. **Resolved — AI roster scoping mismatch fixed.** `narrate.ts::extractRosterSelection` now accepts
   both bare ids and the actual stored `{ id, name, claimedBy }` object shape, so story generation
   correctly scopes to claimed/active combatants.
5. **Asset tree in the previous `ASSETS.md` was aspirational.** No `public/assets/` hierarchy
   (`characters/`, `monsters-npcs/`, `scenes/`, `conditions/`, `ui/`, `audio/`) exists. The only
   shipped art is `public/sprites/combatants/*.svg`. (Corrected in the refreshed `ASSETS.md`.)
6. **`.design/` mockups are Tailwind-CDN references, not the product UI.** They use Tailwind CDN +
   Google Fonts / Material Symbols; the shipped app uses `src/styles/global.css` (plain CSS, dark
   theme) and Astro components. `.design/` is not part of the build.
7. **`README.md` is boilerplate.** `astro-app/README.md` is the default Astro starter kit README
   (it references `npm`, which conflicts with this monorepo's `pnpm` convention in `AGENTS.md`).
8. **`SESSION` KV binding is declared but unused in code.** `astro-app/wrangler.jsonc` binds
   `SESSION`, but no `astro-app` source reads it; all session state lives in the Durable Object.
9. **`GET /games/{game_id}` accepts but does not use `user_id`.** The parameter is accepted for
   forward-compatibility (the client passes it) but the handler ignores it.
10. **Role terminology is split.** Product language is **Host / Guest / Player**; code uses GM mode
    (`mode: "gm"`, "Game Master" radio) plus the derived `EffectiveRole` strings. The mapping is:
    Host ⇄ Game Master, Guest/Player ⇄ Player mode. This is consistent but has two vocabularies.
11. **`starter.py::CombatEncounter` starts `round_number` at 0 in its constructor** and sets it to 1
    in `start_encounter()`. `rules_api.py::resolve-turn` overrides `round_number` from the stored
    state before resolving, so the stored value (starts at 1) wins.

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
- Scripts (`package.json`): `dev`, `build`, `preview`, `deploy`, `astro`. Node `>=22.23.4`.
  `deploy` is `astro build && wrangler deploy` (same convention as `apps/client-x`).

**`rules_engine/wrangler.jsonc` (`saga-time-rules`)**
- `main`: `src/entry.py`; `compatibility_flags: ["python_workers"]`.
- `durable_objects.bindings`: `GAME_SESSIONS` → class `GameSession`.
- `migrations`: tag `v2`, `new_sqlite_classes: ["GameSession"]`.
- `pyproject.toml`: `name = "saga-time-rules"`, `requires-python = ">=3.12"`, dep `fastapi`,
  dev group `workers-py`.

**Deploy**: two GitHub Actions workflows under `.github/workflows/`, both on push to `main` and
`workflow_dispatch`:
- `deploy-rules-engine.yml` — path filter `apps/singbaobao-dnd/rules_engine/**`, `working-directory:
  rules_engine`, using `astral-sh/setup-uv@v5` then `uv sync` +
  `uv run pywrangler deploy --name saga-time-rules`.
- `deploy-astro-app.yml` — path filter `apps/singbaobao-dnd/astro-app/**`, `working-directory:
  apps/singbaobao-dnd/astro-app`, using `pnpm/action-setup@v4` (pnpm `12.21.0`) +
  `actions/setup-node@v4` then `pnpm install` + `pnpm run deploy` (`astro build && wrangler
  deploy`). `astro-app` is a **standalone** app (not a `pnpm-workspace` member — the root glob
  `apps/*` does not match the nested `apps/singbaobao-dnd/astro-app`), so it is installed from its
  own directory using its own `pnpm-lock.yaml`, never via a repo-wide `pnpm install`.

Both use the `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` secrets. The Astro worker can also be
deployed manually with `pnpm --dir apps/singbaobao-dnd/astro-app run deploy`.

## 14. Verification

After any change touching rosters, combat, or narration:
1. `astro-app`: `pnpm --dir apps/singbaobao-dnd/astro-app run build` (Astro build + type checks),
   and `astro check` where available. (From the repo root; `pnpm --filter saga-time build` is a
   no-op because that app also declares `dev`/`local`/`check`/`test` but not a root-build hook.)
2. `rules_engine`: `uv sync` then `uv run pywrangler deploy --dry-run` (or `pywrangler dev`) to
   validate imports and the Durable Object migration; `python -m py_compile src/*.py` for a fast
   syntax gate.
3. Exercise (two browsers): create a game → join from a second browser → claim → unclaim →
   resolve a turn → confirm both `state_sync` broadcasts (roster + `last_action`/`last_turn`) land
   on all sockets, including after a tab refocus (reconnect) and after DO hibernation. Then press
   **Run** on the acting client and confirm the animated **"Old sage"** textbox (`#ai-churn-floater`)
   appears on **both** clients at the same time — the acting client renders it locally and relays a
   `run_narration` frame that the other client renders on receipt — and that a duplicate/retransmitted
   frame does not restart the animation mid-flight.
4. **Two-session UX and authorization checklist (Host + Player, desktop and mobile):**
   1. Create a game in Session A and join its Game ID in Session B. Claim Lyra for B; verify both
      clients receive the roster through `state_sync`, and the claimed entry has B's
      `owner_user_id`/controller. When Lyra is active, B sees `"Your Turn Now: Lyra"` and an enabled
      **Run** button; resolve it and verify no monster-control 403 occurs. On A (the GM), the same
      PC-owned turn must read `"Active Turn: Lyra"` with a `Held by <B>` badge — it must **never**
      show `"Your Turn Now: Lyra"` — while A's **Run** button stays enabled only for GM takeover.
      When an enemy is active, B sees Host control and cannot run it, while A sees `"Your Turn Now"`
      for the monster and can run it. Confirm `turn_order_ids`, `last_action`, and `last_turn` agree
      after resolution.
   2. Verify the Take Turn section has no **New Encounter** or **Refresh State** buttons, and that
      game creation, joining, focus/reconnect sync, and automatic WebSocket updates still work.
   3. Verify no bottom-left **Player Stats** / **NPC Stats** / **Full Log** tab panel exists; clicking
      a character sprite (full pill or collapsed strip) opens **Character Info** without changing the
      roster. Click **Full Log** (far left of `#compact-layout-bar`): `#full-log-modal` opens showing
      `#events-log`; close it via `#full-log-close`, backdrop click, and Escape, and confirm the log
      keeps accumulating across closes.
   4. In expanded mode, verify full claim pills appear and the compact strip is hidden. Collapse the
      top/claim sections: the toggle is at the far right of `#compact-layout-bar` with its chevron
      pointing **up (`▴`)** while expanded and **down (`▾`)** once collapsed, next to **Full Log** on
      the far left and the read-only circular-icon/name/HP strip (no remove `"×"`) in between.
      Clicking the toggle flips the state and the label (`Collapse panels` ⇄ `Expand panels`); the
      chevron must match. Clicking a strip icon opens Character Info; Take Turn and Old Sage move up.
      Verify the same layout on mobile, persistence after reload, and continued WebSocket/store updates.
   5. In the header's **Characters** sub-section, confirm the `Player` / `Non-Player` controls behave
      as tabs (`aria-selected` follows the active tab; Arrow/Home/End switch and move focus) and the
      NPC tab is labeled **Non-Player** with the note
      **Non-player characters can only be controlled by Game Master** in its panel. Both the PC and
      NPC pickers show an inline **Add** button (same background/border/hover/text colour as
      **Create Game**) to the right of their dropdown (not on a separate row).
   6. Verify the **Take Turn** (left) and **Old Sage says..** (right) cards share the same height in
      their row, with internal scrolling when the turn effect/log content overflows.
   7. On a fresh load before any game exists, confirm the **Game Master** radio is selected and the
      adventure selector is visible immediately (even if `localStorage["dnd_panels_collapsed"]` was
      `"1"`), while `#compact-layout-bar` (**Full Log** + **Expand/Collapse panels**) is **not**
      visible and `#claim-characters-section` is hidden. Click the **Player** radio: the top section
      switches to the Game ID input / **Join Game** controls immediately (no separate **Expand panels**
      click); click **Game Master** to switch back to the adventure selector. After **Create Game**
      (Host) or **Join Game** (Player), the top section and the Claim Characters section are shown
      fully expanded (not compact), and the bottom bar (Full Log left, pills, Expand/Collapse right)
      appears.
   8. In a mobile viewport (≤640px), claim enough characters/NPCs (or shrink the width) so the pills
      wrap to a second row in both **Claim Characters** and the collapsed `#party-hp-strip`: verify the
      rows stay left-aligned with a consistent gap and no vertical offset or overlap.
5. **Additional regression checks:** adding a character triggers the animated `1d20 + DEX` initiative
   modal and sorts the full claim pills; the modal stays open until click/Escape dismissal. Joining
   by Game ID syncs the Host's encounter title, the unified turn banner updates on `state_sync`, and
   no enemy/NPC active-state is lost after refresh. Roll several initiatives/attacks to confirm
   values cover the expected 1–20 range and are not a seeded sequence.

Note remaining assumptions: OpenRouter availability/model list, and that the platform's Python
Worker runtime supports the FastAPI/Pydantic versions resolved by `uv`.
