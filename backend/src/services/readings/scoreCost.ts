/** What the readings of a scoring run cost, from the tokens each answer used (scripts/readings/score.ts only). */

export interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number }

export const noUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

/** US dollars per million tokens. A run that a model missing here took part in has no cost figure. */
const PRICES: Record<string, Usage> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
};

export function costOf(model: string, u: Usage): number | null {
  // The API may name the dated snapshot that answered.
  const p = PRICES[model] ?? PRICES[model.replace(/-\d{8}$/, '')];
  if (!p) return null;
  return (u.input * p.input + u.output * p.output + u.cacheRead * p.cacheRead + u.cacheWrite * p.cacheWrite) / 1_000_000;
}

/**
 * The cost of a run: each attempt at the price of the model that answered it,
 * which is the fallback's for a request the asked model refused. Null when any
 * of them has no price: a partial sum would read as the whole.
 */
export function costOfAttempts(asked: string, attempts: ReadonlyArray<{ usage: Usage; servedBy: string | null }>): number | null {
  let sum = 0;
  for (const a of attempts) {
    // No answer, no tokens: nothing to price.
    if (a.servedBy === null && a.usage.input + a.usage.output + a.usage.cacheRead + a.usage.cacheWrite === 0) continue;
    const cost = costOf(a.servedBy ?? asked, a.usage);
    if (cost === null) return null;
    sum += cost;
  }
  return sum;
}
