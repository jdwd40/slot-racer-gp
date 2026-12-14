// Optional race rules (#212): stop-and-go penalties and fuel, each on or off, chosen before a race (title setup, or the
// host in an online lobby) and fixed for that race. Both default on, which is the game as it always was.
//
// - stopGo off: contact still moves the cars and voids the lap for records, but no at-fault contact is judged, so there are
//   no warnings, no stop-and-go and no fallback time penalties.
// - fuel off: the tank never drains, the HUD hides its fuel readouts and Pit asks for no fuel stop (the AI plans none). The
//   pit lane still serves a stop-and-go when penalties are on.
//
// Plain data: shared by the browser, the race core and the room server.

export interface RaceRules { stopGo: boolean; fuel: boolean; }
export type RuleId = keyof RaceRules;
export const RULE_IDS: readonly RuleId[] = Object.freeze(['stopGo', 'fuel'] as const);

export const DEFAULT_RULES: Readonly<RaceRules> = Object.freeze({ stopGo: true, fuel: true });
/** #215: a fresh offline setup (title races and championships) starts with both rules off; online rooms keep DEFAULT_RULES. */
export const OFFLINE_RULES: Readonly<RaceRules> = Object.freeze({ stopGo: false, fuel: false });

/** Rules from anything: each flag that is not exactly `false` is on (so a missing or malformed value is the default). */
export function rulesOr(x: unknown): Readonly<RaceRules> {
  const o = (x && typeof x === 'object' ? x : {}) as Partial<Record<RuleId, unknown>>;
  return Object.freeze({ stopGo: o.stopGo !== false, fuel: o.fuel !== false });
}

export const isDefaultRules = (r: Readonly<RaceRules>): boolean => r.stopGo && r.fuel;
