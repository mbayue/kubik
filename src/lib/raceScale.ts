/** Round tick values from 0 up to `maxMs`, at most five steps, for a shared time axis. */
export function buildTimeTicks(maxMs: number): number[] {
  if (!Number.isFinite(maxMs) || maxMs <= 0) return [0];
  const rough = maxMs / 5;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step =
    [1, 2, 5, 10].map((m) => m * power).find((s) => s >= rough) ?? 10 * power;
  const ticks: number[] = [];
  for (let value = 0; value <= maxMs; value += step) ticks.push(value);
  return ticks;
}
