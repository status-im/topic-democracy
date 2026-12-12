export type OptionResult = { result: number; approves: bigint };

// Undefined means at least one track is unfinished. Null means the final vote has no unique winner.
export function parameterWinner(results: readonly OptionResult[]): number | null | undefined {
  if (results.some(option => !option.result)) return undefined;
  let winner: number | null = null;
  let best = 0n;
  for (const [index, { result, approves }] of results.entries()) {
    if (result !== 2) continue;
    if (approves > best) {
      best = approves;
      winner = index;
    } else if (approves === best) winner = null;
  }
  return winner;
}
