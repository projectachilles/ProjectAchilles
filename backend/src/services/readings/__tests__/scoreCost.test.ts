import { describe, it, expect } from 'vitest';
import { costOf, costOfAttempts, noUsage } from '../scoreCost.js';

const used = (servedBy: string | null, input = 1_000_000, output = 0) => ({ servedBy, usage: { ...noUsage(), input, output } });

describe('the cost of a scoring run', () => {
  it('prices each answer by the model that gave it', () => {
    // 1M input tokens: US$4 on Opus 5.5, US$5 on Opus 4.8.
    expect(costOfAttempts('claude-opus-5-5', [used('claude-opus-5-5'), used('claude-opus-4-8')])).toBeCloseTo(9);
    expect(costOfAttempts('claude-opus-5-5', [used('claude-opus-5-5'), used('claude-opus-5-5')])).toBeCloseTo(8);
  });

  it('has no figure when a model that answered has no price: a partial sum would read as the whole', () => {
    expect(costOfAttempts('claude-opus-5-5', [used('claude-opus-5-5'), used('claude-opus-5')])).toBeNull();
  });

  it('a request that got no answer costs nothing, whatever model was asked', () => {
    expect(costOfAttempts('claude-opus-5', [used(null, 0), used('claude-opus-4-8')])).toBeCloseTo(5);
  });

  it('knows a dated snapshot by its model', () => {
    expect(costOf('claude-opus-4-8-20260901', used(null).usage)).toBeCloseTo(5);
  });
});
