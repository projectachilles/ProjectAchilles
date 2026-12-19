import { describe, it, expect } from 'vitest';
import { ANSWER_JSON_SCHEMA, parseAnswer } from '../answer.js';

const good = {
  what_happened: 'Stage 2 timed out [E3].',
  stages: [{ stage: 1, finding: 'ran', evidence: ['E2'] }],
  cause_established: true,
  proposal: { kind: 'none', stage: 0, weaker_to: 'not_applicable', evidence: [], reason: '' },
};

/** Keywords structured outputs reject (schema rules: no length, number or array limits, no oneOf/not). */
const UNSUPPORTED = ['minLength', 'maxLength', 'minimum', 'maximum', 'multipleOf', 'maxItems', 'oneOf', 'not', 'pattern'];

function walk(node: unknown, visit: (o: Record<string, unknown>) => void): void {
  if (Array.isArray(node)) { node.forEach((n) => walk(n, visit)); return; }
  if (node && typeof node === 'object') {
    visit(node as Record<string, unknown>);
    Object.values(node).forEach((n) => walk(n, visit));
  }
}

describe('the answer format', () => {
  it('uses only what structured outputs accept', () => {
    walk(ANSWER_JSON_SCHEMA, (o) => {
      for (const k of UNSUPPORTED) expect(Object.hasOwn(o, k), k).toBe(false);
      if (o.type === 'object') {
        expect(o.additionalProperties).toBe(false);
        // Every property required: no optional parameters, and the order of the answer is the schema's.
        expect([...(o.required as string[])].sort()).toEqual(Object.keys(o.properties as object).sort());
      }
      // No nullable fields: each counts against a cap of 16 union-typed parameters.
      expect(Array.isArray(o.type)).toBe(false);
      expect(Object.hasOwn(o, 'anyOf')).toBe(false);
    });
  });

  it('parses an answer the schema describes', () => {
    expect(parseAnswer(JSON.stringify(good))).toEqual(good);
  });

  it('accepts an enum value in another capitalisation, and tidies evidence ids', () => {
    const a = parseAnswer(JSON.stringify({
      ...good,
      stages: [{ stage: 1, finding: 'Ran', evidence: [' e2 ', 'E2'] }],
      proposal: { kind: 'Stopped_By_Control', stage: 2, weaker_to: 'NOT_APPLICABLE', evidence: ['e7', 'E7 '], reason: 'x' },
    }));
    expect(a?.stages[0]).toEqual({ stage: 1, finding: 'ran', evidence: ['E2'] });
    expect(a?.proposal.kind).toBe('stopped_by_control');
    expect(a?.proposal.evidence).toEqual(['E7']);
  });

  it.each([
    ['not JSON', 'I cannot help with that'],
    ['a cut-off answer', '{"what_happened":"Stage 2'],
    ['a missing field', JSON.stringify({ ...good, proposal: undefined })],
    ['a kind outside the list', JSON.stringify({ ...good, proposal: { ...good.proposal, kind: 'protected' } })],
    ['a stage that is not a whole number', JSON.stringify({ ...good, proposal: { ...good.proposal, stage: 1.5 } })],
    ['evidence that is not a list of ids', JSON.stringify({ ...good, proposal: { ...good.proposal, evidence: 'E1' } })],
  ])('gives null for %s', (_name, text) => {
    expect(parseAnswer(text)).toBeNull();
  });

  it('reads an evidence id written in brackets, and keeps anything else as it is', () => {
    const a = parseAnswer(JSON.stringify({ ...good, proposal: { ...good.proposal, kind: 'weaker', weaker_to: 'detected', evidence: ['[E3]', '(e4)', ' E5 ', 'E3', 'E6 and E7', 'stage 2'] } }));
    expect(a!.proposal.evidence).toEqual(['E3', 'E4', 'E5', 'E6 AND E7', 'STAGE 2']);
  });

  it('refuses a key the format does not have, at every level', () => {
    expect(parseAnswer(JSON.stringify({ ...good, verdict: 'protected' }))).toBeNull();
    expect(parseAnswer(JSON.stringify({ ...good, proposal: { ...good.proposal, to: 'protected' } }))).toBeNull();
    expect(parseAnswer(JSON.stringify({ ...good, stages: [{ stage: 1, finding: 'ran', evidence: [], note: 'x' }] }))).toBeNull();
  });
});
