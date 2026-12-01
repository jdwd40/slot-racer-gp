// Player-visible text comes from the bundled string table (assets/ui/strings.json).
import strings from '../assets/ui/strings.json';

// the build ships it as one id -> text object (vite.config.ts, #188); the authored list is what tests and the dev server read
const table = (strings as { strings: { id: string; text: string }[] | Record<string, string> }).strings;
const SRC: Record<string, string> = Array.isArray(table) ? Object.fromEntries(table.map((s) => [s.id, s.text])) : table;

/** Look up a string by id, substituting {name} placeholders; unknown ids fall back to the id itself. */
export function t(id: string, vars?: Record<string, string | number>): string {
  let out = SRC[id] ?? id;
  if (vars) for (const k of Object.keys(vars)) out = out.split(`{${k}}`).join(String(vars[k]));
  return out;
}
