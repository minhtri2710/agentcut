export type CutSide = "head" | "tail";
export type RemovedRange = [start: number, end: number, kind: "edge" | "seam"];
export type CutRanges = { group: string; asset: string; head?: RemovedRange; tail?: RemovedRange; detached?: true };
type Piece = { id: string; asset?: string; cut_ranges?: CutRanges; reverse?: boolean; freeze?: boolean; loop?: boolean; keyframes?: { speed?: unknown } };

export const nearCut = (a: number, b: number) => Math.abs(a - b) <= 5e-6;
export const sameRange = (a: RemovedRange | undefined, b: RemovedRange | undefined) =>
  !!a && !!b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

export function isRemovedRange(r: unknown): r is RemovedRange {
  return Array.isArray(r) && r.length === 3 && Number.isFinite(r[0]) && Number.isFinite(r[1]) && r[0] >= 0 && r[1] > r[0] && (r[2] === "edge" || r[2] === "seam");
}

export function cutEdge(c: Piece, side: CutSide, source: number): RemovedRange | undefined {
  const cut = c.cut_ranges;
  if (!cut?.group || cut.asset !== c.asset || c.reverse || c.freeze || c.loop || c.keyframes?.speed) return;
  const r = cut[side];
  if (isRemovedRange(r) && nearCut(source, r[side === "head" ? 1 : 0])) return r;
}

export function sameCut(a: Piece, b: Piece) {
  return !!a.cut_ranges?.group && a.cut_ranges.group === b.cut_ranges?.group && a.asset === b.asset && a.cut_ranges.asset === a.asset && b.cut_ranges.asset === b.asset;
}
