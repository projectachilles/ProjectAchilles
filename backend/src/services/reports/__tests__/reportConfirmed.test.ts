import { describe, it, expect, beforeEach, vi } from 'vitest';

// The execution report says where a person's confirmation is in it: a count of
// the overrides in effect on the results in scope, and a mark on each stage of
// the runs list whose outcome rests on one. With confirming off the report asks
// for nothing more and says nothing.

const gate = vi.hoisted(() => ({ on: true }));
vi.mock('../../readings/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../readings/config.js')>()),
  confirmationAvailable: () => gate.on,
  overridesHonoured: () => gate.on,
}));

const { scopeRequest } = await import('../reportQueries.js');
const { parseRuns, parseScope } = await import('../reportParsers.js');
const { overridesInEffectAggs, overridesInEffectOf } = await import('../../readings/confirmedFields.js');

const TEST = 'c3f1a2b4-0000-4000-8000-000000000001';
const TASK = '9d2f6c1e-0000-4000-8000-00000000000a';

function stageHit(n: number, code: number, flags: Record<string, unknown> = {}) {
  return {
    _id: `${TASK}::S${n}`,
    _source: {
      event: { ERROR: code },
      f0rtika: { is_bundle_control: true, bundle_name: 'Chain', test_name: `Stage ${n}`, control_id: `S${n}`, control_validator: `Stage ${n}`, category: 'intel-driven', ...flags },
    },
  };
}
const runsResponse = (hits: unknown[]) => ({
  aggregations: { runs: { buckets: [{ key: `bundle::${TEST}::h1::1736499600000`, doc_count: hits.length, completed: { value: 1736499600000 }, started: { value: null }, members: { hits: { hits } } }] } },
});
const marks = (hits: unknown[]) => parseRuns(runsResponse(hits))[0].stages.map((s) => [s.outcome, s.confirmed ?? null]);

beforeEach(() => { gate.on = true; });

describe('the count of overrides in effect', () => {
  it('is asked for with the report\'s totals, and only while confirming is available', () => {
    const on = (scopeRequest([]) as { aggs: Record<string, unknown> }).aggs;
    expect(on).toMatchObject(overridesInEffectAggs());
    expect(Object.keys(overridesInEffectAggs())).toEqual(['confirmed_overrides', 'confirmed_set_aside']);
    gate.on = false;
    const off = (scopeRequest([]) as { aggs: Record<string, unknown> }).aggs;
    expect(Object.keys(off).filter((k) => k.startsWith('confirmed'))).toEqual([]);
    expect(overridesInEffectAggs()).toEqual({});
  });

  it('counts by the override\'s id, so a run of many stages is one', () => {
    const aggs = overridesInEffectAggs() as Record<string, any>;
    expect(aggs.confirmed_overrides).toEqual({ cardinality: { field: 'f0rtika.confirmed_override_id' } });
    expect(aggs.confirmed_set_aside).toEqual({
      filter: { term: { 'f0rtika.confirmed_not_prevented': true } },
      aggs: { overrides: { cardinality: { field: 'f0rtika.confirmed_override_id' } } },
    });
  });

  it('reads the answer, and is nothing where none is in effect', () => {
    expect(overridesInEffectOf({ confirmed_overrides: { value: 3 }, confirmed_set_aside: { doc_count: 6, overrides: { value: 1 } } })).toEqual({ overrides: 3, setAside: 1 });
    expect(overridesInEffectOf({ confirmed_overrides: { value: 2 } })).toEqual({ overrides: 2, setAside: 0 });
    // Cardinality is an estimate: the part is never more than the whole.
    expect(overridesInEffectOf({ confirmed_overrides: { value: 1 }, confirmed_set_aside: { overrides: { value: 2 } } })).toEqual({ overrides: 1, setAside: 1 });
    for (const none of [undefined, null, {}, { confirmed_overrides: { value: 0 } }, { confirmed_overrides: { value: null } }, { confirmed_overrides: 'x' }, []]) {
      expect(overridesInEffectOf(none)).toBeNull();
    }
  });

  it('reaches the report\'s scope', () => {
    expect(parseScope({ aggregations: { confirmed_overrides: { value: 2 }, confirmed_set_aside: { overrides: { value: 1 } } } }).confirmed).toEqual({ overrides: 2, setAside: 1 });
    expect(parseScope({ aggregations: {} }).confirmed).toBeNull();
  });
});

describe('the mark on a stage of the runs list', () => {
  const STOPPED = { confirmed_detected: true, confirmed_stage_detected: true, confirmed_prevented: true, confirmed_stage_prevented: true };
  const EDR_STOPPED = { defender_detected: true, defender_stage_detected: true, defender_stage_prevented: true, defender_prevention_action: 'blocked' };

  it('is on the stage a person confirmed, and on no other', () => {
    expect(marks([stageHit(1, 101), stageHit(2, 999, STOPPED), stageHit(3, 0)])).toEqual([['unprotected', null], ['prevented', 'prevented'], ['skipped', null]]);
  });

  it('is absent where an EDR\'s own evidence gives the same outcome', () => {
    expect(marks([stageHit(1, 999, { ...STOPPED, ...EDR_STOPPED })])).toEqual([['prevented', null]]);
    expect(parseRuns(runsResponse([stageHit(1, 999, EDR_STOPPED)]))[0].stages[0]).not.toHaveProperty('confirmed');
  });

  it('says a lowering where the set-aside changed the stage', () => {
    const aside = { confirmed_not_prevented: true };
    expect(marks([stageHit(1, 101, { defender_detected: true, defender_stage_detected: true, ...aside }), stageHit(2, 999, { ...EDR_STOPPED, ...aside })]))
      .toEqual([['detected', null], ['detected', 'not_prevented']]);
    expect(marks([stageHit(1, 101, { defender_stage_detected: true, ...aside, confirmed_not_detected: true })])).toEqual([['unprotected', 'not_detected']]);
  });

  it('with confirming off nothing is marked, whatever is on the documents', () => {
    gate.on = false;
    expect(marks([stageHit(1, 999, STOPPED)])).toEqual([['inconclusive', null]]);
  });
});
