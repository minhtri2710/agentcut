/** The time covered by [start, end] intervals that may overlap (decoder waits of layers read at once): their union, never their sum. */
export function unionMs(iv: [number, number][]): number {
  let sum = 0, end = -Infinity;
  for (const [a, b] of [...iv].sort((x, y) => x[0] - y[0])) { if (b <= end) continue; sum += b - Math.max(a, end); end = b; }
  return sum;
}
