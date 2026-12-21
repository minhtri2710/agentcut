// The reason recorded with a history entry. A leaf module: the server (project.ts checkWhy, api.ts) and the page (review fix) share one rule.
export const WHY_MAX = 500;
/** what a one-line why cannot hold: control characters (a line break or tab included), lone surrogates and line or paragraph separators. Joiners, direction marks and emoji sequences are text. */
export const WHY_BAD = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u;
/** Text made by the program (a clip id, a finding's message) as a valid why: each run of whitespace and refused characters becomes one space, cut to WHY_MAX code points (never inside a pair); undefined when nothing is left. */
export function cleanWhy(text: string): string | undefined {
  const chars = [...text.replace(/[\s\p{Cc}\p{Cs}\p{Zl}\p{Zp}]+/gu, " ").trim()];
  if (!chars.length) return undefined;
  return chars.length <= WHY_MAX ? chars.join("") : chars.slice(0, WHY_MAX - 1).join("").trimEnd() + "…";
}
