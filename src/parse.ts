// Leaf module for EditError, number and time parsing, and animation specs (shared by model.ts and anim.ts without a cycle; the page reads it through audiofx.ts and color.ts).
import type { Easing } from "./ease.ts";
import { timeValue } from "./time-parse.ts";

export type Dict = Record<string, any>;

export class EditError extends Error {
  constructor(message: string, public code = "invalid", public hint?: string, public path?: string, public details?: Dict) { super(message); }
  toJSON() {
    const d: Dict = { code: this.code, message: this.message };
    if (this.hint) d.hint = this.hint;
    if (this.path) d.path = this.path;
    if (this.details) Object.assign(d, this.details);
    return d;
  }
}

export const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function parseTime(v: unknown, field = "time"): number {
  const n = timeValue(v);
  if (Number.isFinite(n)) return n;
  throw new EditError(`${field}: cannot parse time ${JSON.stringify(v)}`, "bad_time", "use seconds (2.5), '2.5s', '1500ms' or 'mm:ss.ms'");
}

export interface Anim { type: string; duration: number; ease?: Easing; [k: string]: any }
export function normAnim(v: unknown, dflt: number): Anim | null {
  if (v === undefined || v === null || v === false || v === "none" || v === "") return null;
  if (typeof v === "string") return { type: v, duration: dflt };
  if (typeof v === "object") {
    const d: any = { ...(v as Dict) };
    if (d.type === "none" || d.type === "") return null;
    d.duration = parseTime(d.duration ?? dflt, "duration");
    return d;
  }
  throw new EditError(`bad animation spec ${JSON.stringify(v)}`, "bad_anim");
}
