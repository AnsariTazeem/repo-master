/** Moves between hunks one at a time and stops at the first and last. */
export function stepHunk(current: number, delta: -1 | 1, count: number) {
  if (count <= 0) return 0;
  return Math.min(count - 1, Math.max(0, current + delta));
}
