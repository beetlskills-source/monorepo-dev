import type { CombatantSpec } from "../../pages/apis/turn";

export interface EncounterScenario {
  id: string;
  title: string;
  description?: string;
  maxRounds?: number;
  combatants: CombatantSpec[];
}

type ScenarioModule = {
  scenario?: EncounterScenario;
  default?: EncounterScenario;
};

const modules = import.meta.glob<ScenarioModule>("./*.ts", {
  eager: true,
});

export function getScenarios(): EncounterScenario[] {
  const list: EncounterScenario[] = [];

  for (const [path, mod] of Object.entries(modules)) {
    if (path.endsWith("/index.ts")) continue;
    const item = mod.scenario ?? mod.default;
    if (item && Array.isArray(item.combatants)) {
      list.push(item);
    }
  }

  return list;
}