# `ASSETS.md` — `singbaobao-dnd` ("Saga Time")

> Status: **code-grounded.** Every asset path, key, and UI binding below was verified against the
> current contents of `astro-app/` and `rules_engine/`, and is consistent with `SPEC.md`.
> A previous revision of this file described an aspirational `public/assets/...` hierarchy that
> **does not exist**; that is corrected here. Divergences are flagged in
> [§6 Gaps & Mismatches](#6-gaps--mismatches).

## 1. Purpose & Framework Context

This document defines how visual assets are organized and bound to gameplay in
**`singbaobao-dnd`**, a real-time multiplayer tabletop RPG modeled on Dungeons & Dragons (SRD-style)
mechanics, with clear kid-friendly framing, built across two Cloudflare Workers
(`astro-app` and `rules_engine`).

- **Source of truth:** Align asset paths, keys, and UI bindings with [SPEC.md](file:///c:/monorepo/apps/singbaobao-dnd/SPEC.md).
  Do not invent undocumented paths or keys.
- **D&D mechanics, kid-friendly framing:** Art supports D&D-inspired play — character classes,
  weapon/spell actions, status conditions (`Poisoned`, `Dodging`, `Burning`), round-robin **rounds**,
  and individual character **turns** — using approachable language (e.g., the lore blurbs in
  [combatantSprites.ts](file:///c:/monorepo/apps/singbaobao-dnd/astro-app/src/scripts/combatantSprites.ts) and the
  "Old Sage" narrator floater in `combatTurnEffects.ts`).
- **Role & state clarity:** Assets help players tell apart the **Host** (creates the game and shares
  the Game ID), **Guests** (join by Game ID), and **Players** (Guests who have claimed at least one
  Player Character), while tracking the live **party roster** and the shared **unified story**.
- **Initial-load landing view:** before a session exists the page defaults to the **Game Master** role
  with the adventure selector visible and no combatant sprites rendered — the `#compact-layout-bar`
  (Full Log / pills / Expand-Collapse) and `#claim-characters-section` stay hidden until the Host
  creates a game or a Player joins by Game ID (see [SPEC.md §9.5 item 6](file:///c:/monorepo/apps/singbaobao-dnd/SPEC.md#95-ux-features-implemented)).

## 2. Worker Layout & Asset Locations (verified)

```
apps/singbaobao-dnd/
├── astro-app/                       # Cloudflare Worker: Astro SSR (name "saga-time")
│   └── public/                      # served from origin root; binding ASSETS → ./dist/client
│       ├── sprites/
│       │   └── combatants/          # THE ONLY shipped art: 15 combatant portraits (*.svg)
│       ├── favicon.ico
│       └── favicon.svg
└── rules_engine/                    # Cloudflare Worker: Python / FastAPI (name "saga-time-rules")
    └── src/
        ├── entry.py                 # WorkerEntrypoint + WebSocket routing
        ├── game_session.py          # GameSession Durable Object
        ├── rules_api.py             # FastAPI app (all HTTP routes)
        └── starter.py               # D&D domain model + CombatEncounter
```

There is **no** `public/assets/`, `characters/`, `monsters-npcs/`, `scenes/`, `conditions/`, `ui/`,
or `audio/` directory. All files under `astro-app/public/` are listed above. Astro serves `public/`
contents at the site root, so the sprite referenced as `"/sprites/combatants/kael.svg"` resolves to
`astro-app/public/sprites/combatants/kael.svg`.

`rules_engine/` ships **no** static assets; it only serves JSON over HTTP and WebSocket frames.

## 3. Combatant Sprites

### 3.1 Shipped files

15 SVG portraits live in `astro-app/public/sprites/combatants/`:

| File | Used by |
| --- | --- |
| `talia.svg` | PC Talia (Ranger, `ember-forge-raiders`) |
| `orin.svg` | PC Orin (Sorcerer, `ember-forge-raiders`) |
| `kael.svg` | PC Kael (`goblin-ambush`, `sunken-shrine`); **default fallback for player-role** |
| `rowan.svg` | PC Rowan (Fighter, `harbor-ambush`) |
| `sora.svg` | PC Sora (Mage, `harbor-ambush`) |
| `bram.svg` | PC Bram (Fighter, `ruined-watchtower`) |
| `lyra.svg` | PC Lyra (Wizard, `ruined-watchtower`, `sunken-shrine`) |
| `goblin-scout-a.svg` | Monster Goblin Scout A (`goblin-ambush`) |
| `goblin-scout-b.svg` | Monster Goblin Scout B (`goblin-ambush`) |
| `cinder-brute.svg` | Monster Cinder Brute (`ember-forge-raiders`); **default fallback for monster/npc-role** |
| `dock-cutthroat.svg` | Monster Dock Cutthroat (`harbor-ambush`) |
| `tide-hulker.svg` | Monster Tide Hulker (`harbor-ambush`) |
| `bog-lurker.svg` | Monster Bog Lurker (`ruined-watchtower`, `sunken-shrine`) |
| `spore-viper.svg` | Monster Spore Viper (`ruined-watchtower`) |
| `moss-clad-sentinel.svg` | Monster Moss-Clad Sentinel (`sunken-shrine`) |

### 3.2 Sprite resolution (`combatantSprites.ts`)

Resolution lives in [combatantSprites.ts](file:///c:/monorepo/apps/singbaobao-dnd/astro-app/src/scripts/combatantSprites.ts):

- `SPRITE_BY_NAME` maps a **lowercased, trimmed combatant `name`** to a `/sprites/combatants/*.svg`
  path (e.g. `"goblin scout a"` → `goblin-scout-a.svg`, `"moss-clad sentinel"` →
  `moss-clad-sentinel.svg`).
- `getCombatantSpriteUrl(name, role)`:
  1. if `name.toLowerCase()` is a `SPRITE_BY_NAME` key → that sprite;
  2. else if `role` is `"monster"`, `"npc"`, or `"enemy"` → `/sprites/combatants/cinder-brute.svg`;
  3. else → `/sprites/combatants/kael.svg`.
- `getSelectedCombatantSpriteUrl(combatant, sessionController)` returns `null` unless the combatant
  is claimed by the current actor (`isCombatantSelected`), otherwise the resolved sprite. This is how
  the roster shows a token only for characters the viewer has claimed.

Because the scenario combatant names (see [SPEC.md §11](file:///c:/monorepo/apps/singbaobao-dnd/SPEC.md#11-scenarios-astro-appsrcdatascenarios))
all lower-case to matching `SPRITE_BY_NAME` keys, every shipped scenario combatant currently resolves
to a dedicated sprite.

### 3.3 Character lore (`CHARACTER_LORE_BY_NAME`)

`CHARACTER_LORE_BY_NAME` provides a short, kid-friendly blurb per **player character** name
(`talia`, `orin`, `kael`, `rowan`, `sora`, `bram`, `lyra`). `getCharacterLoreBlurb(name, role)`
falls back to:
- for `monster`/`npc`/`enemy` roles: "A tough encounter foe—watch its attacks, armor, and special
  effects carefully when choosing your next move.";
- otherwise: "A brave adventurer ready to team up, take smart turns, and help clear the encounter."

These blurbs are surfaced by the character detail modal
([combatantModal.ts](file:///c:/monorepo/apps/singbaobao-dnd/astro-app/src/scripts/combatantModal.ts)) via
`buildCharacterDescription`, and by sprite avatars created in
[combatTurnEffects.ts](file:///c:/monorepo/apps/singbaobao-dnd/astro-app/src/scripts/combatTurnEffects.ts).

The same sprites are reused by the **initiative roll modal** (`#initiative-roll-modal`, opened via
`combatantModal.ts::createInitiativeRollModal`) as a circular badge beside the animated `1d20` result,
by the **claimed-character pill badges** (`.claimed-character-chip-icon`,
`gameSession.ts::buildChipIcon`), by the `"Take Turn"` section's active-character icon
(`combatSession.ts::syncTurnOwnershipVisual`), and by the clickable sprites in the full claim pills
and the collapsed-only `#party-hp-strip` (which reuses a circular SVG sprite beside each character's
name and `HP cur/max`, with read-only pills that omit the remove button). The former bottom-left
**Player Stats** / **NPC Stats** panels were removed; per-character stats are reached by clicking a
sprite to open Character Info. All are pure CSS/DOM composition over the same `getCombatantSpriteUrl`
output — no new image files.

## 4. How Assets Bind to Gameplay

Assets are **not** referenced by URL in the HTML documents; they are attached at runtime by client
scripts using the DOM ids documented in [SPEC.md §9.4](file:///c:/monorepo/apps/singbaobao-dnd/SPEC.md#94-key-dom-ids-grounded).

| Gameplay concept | Asset binding | Where |
| --- | --- | --- |
| Combatant token (PC / monster / NPC / enemy) | `getCombatantSpriteUrl` → `<img>` in the roster/turn strip; the `"Take Turn"` active-character icon carries `data-combatant-id` so it opens the Character Info modal | `combatTurnEffects.ts::createSpriteAvatar`, `combatSession.ts::syncTurnOwnershipVisual`, `combatantModal.ts` |
| Claimed-character pill badge | `getCombatantSpriteUrl` → `<img class="claimed-character-chip-icon">` (circular, `data-char-info-id`) inside each `#claim-characters-section` pill | `gameSession.ts::buildChipIcon` |
| Character Info modal (`#character-detail-modal`) | Full portrait (`getCombatantSpriteUrl`, `lg`) + name, role/type, lore blurb, vital stats (HP/AC/Speed/Init), ability scores, actions | `combatantModal.ts::createCharacterDetailModal` |
| Initiative roll modal (`#initiative-roll-modal`) | Sprite badge (`getCombatantSpriteUrl`) + animated `1d20` value, DEX modifier, total `init`, slot position; stays open until dismissed by click/Escape | `combatantModal.ts::createInitiativeRollModal` |
| Full Log modal (`#full-log-modal`) | Text-only encounter log (retained `#events-log` list) opened from `#full-log-btn` on the far left of `#compact-layout-bar`; **no image assets**. The bar itself stays hidden until a session exists (Host **Create Game** / Player **Join Game**), so the button is absent on the landing view | `index.astro`, `combatSession.ts::appendEvents` |
| Collapsed-only party HP strip (`#party-hp-strip`) | Circular SVG sprite, name, and `HP cur/max`; read-only pills have no remove button and are visible only when the top/claim sections are collapsed. Pill rows wrap left-aligned with a consistent gap on mobile (no overlap/offset) | `index.astro` (compact-layout script + `@media (max-width: 640px)`) |
| Claimed vs. available state | Sprite only rendered when the actor has claimed the character (`getSelectedCombatantSpriteUrl` → `null` otherwise) | `combatantSprites.ts`, `gameSession.ts` |
| Round-robin turn indicator | `.combatant-sprite-clickable` highlight (`transform: scale(1.06)`, blue border) + turn animations | `combatantModal.ts`, `combatTurnEffects.ts` |
| Status conditions (Poisoned / Dodging / Burning) | Text labels + action visual cues (`getActionVisualCue`, `ActionOutcomeKind`), no dedicated icon files | `combatTurnEffects.ts` |
| Overall outcome (VICTORY / DEFEAT / NONE) | `triggerOverallOutcomeEffect` / `resolveOverallOutcome`, honoring `prefers-reduced-motion` | `combatTurnEffects.ts` |
| AI narrator ("Old Sage") | `createAiChurnFloater` floating text during AI narration; shown on every party client (the acting client relays a `run_narration` cue over the WebSocket → `game_session.py::broadcast_run_narration`), de-duplicated by `narration_id` | `combatTurnEffects.ts`, `combatSession.ts` |
| Unified story panel | Text only (`#narrative-box`); **no scene artwork** | `StoryPanel.astro`, `combatSession.ts::updateNarrative` |

### 4.1 Creature / concept coverage (mapped to real state fields)

- **A. Creatures (Player Characters, NPCs) and Objects** — used in character selection, the live
  party roster, turn-order strips, and combatant cards. Claimed vs. available is tracked by
  `claimed_pcs[].claimedBy` and `combatants[].owner_user_id` (see
  [SPEC.md §5](file:///c:/monorepo/apps/singbaobao-dnd/SPEC.md#5-authoritative-state-model)).
- **B. NPC / monsters** — the active roster the Host enables is `active_npcs[]`; encounter enemies
  are `combatants[]` with `role` in the shared `ENEMY_ROLES` set (`"monster"` / `"npc"` / `"enemy"`),
  which all resolve to the same monster sprite fallback (`cinder-brute.svg`).
- **C. Unified story (AI-generated, at the end of each turn)** — persisted to
  `narrative` / `narrative_entries` and broadcast via the `state_sync` frame; rendered as text in
  `#narrative-box`. There is **no** scene/illustration asset today.
- **D. Actions (Weapon / Spell), movements, and conditions** — represented by text + animation cues
  (`ActionInput`, `ConditionInput`), not sprite sheets. Condition types are exactly
  `Poisoned`, `Dodging`, `Burning`.
- **E. Role, turn & roster UI** — role badges and turn/round counters are **DOM/CSS, not image
  files**. Role is derived by `getCurrentRoleName()`; round/turn come from
  `round_number` / `max_rounds` / `turn_index` / `turn_order_ids`.

## 5. Licensing & Attribution

All 15 `combatants/*.svg` and the favicon files are **original project art** shipped in
`astro-app/public/`. No third-party art, fonts, or audio are currently bundled in `public/`
(the `.design/` mockups load Tailwind CDN + Google Fonts / Material Symbols, but they are not built
or served). Before public release, confirm the ownership/license of the 15 sprite SVGs.

## 6. Gaps & Mismatches

Recorded here (no working code was changed):

1. **No `public/assets/...` tree.** The prior `ASSETS.md` described
   `sprites/`, `characters/`, `monsters-npcs/`, `scenes/`, `conditions/`, `ui/`, `audio/` — none
   exist. The only shipped art is `public/sprites/combatants/*.svg` + `favicon.ico`/`favicon.svg`.
2. **No scene, condition, UI-badge, or audio assets.** Story, conditions, role badges, round/turn
   markers, and all effects are text/DOM/CSS, not image or sound files.
3. **Asset URLs are runtime, not HTML.** Sprites are injected by `combatantSprites.ts`; there are no
   `<img src="/sprites/...">` in `index.astro` or components.
4. **`monsters-npcs/` split does not exist.** Monster/NPC/enemy vs. player distinction is a single
   `role` string (`"monster" | "npc" | "enemy" | "player"`) resolved to one of two default sprites.
5. **Sprite names must stay in sync with scenario names.** `SPRITE_BY_NAME` is keyed on the
   lowercased combatant `name`; renaming a combatant in `src/data/scenarios/*.ts` without updating
   `SPRITE_BY_NAME` silently falls back to `kael.svg` (player) or `cinder-brute.svg` (enemy roles).

## 7. Verification

After adding/renaming a combatant or sprite:
1. Add the SVG under `astro-app/public/sprites/combatants/` and a matching **lowercased** key in
   `SPRITE_BY_NAME` (`combatantSprites.ts`).
2. Ensure the scenario `name` in `astro-app/src/data/scenarios/*.ts` lower-cases to that key.
3. Run `pnpm --dir apps/singbaobao-dnd/astro-app run build` (Astro/type checks) from the repo root, then load a game and
   confirm the claimed roster renders the expected token (and the fallback sprite otherwise).
