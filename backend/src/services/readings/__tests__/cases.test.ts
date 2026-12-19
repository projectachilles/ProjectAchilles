import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { buildEvidencePack, renderPack } from '../evidencePack.js';
import { CASE_FAMILIES } from '../gates.js';
import type { ExpectedProposal, ReadingCase } from '../gates.js';
import { checkProposal } from '../proposalCheck.js';
import type { ReadingAnswer } from '../answer.js';
import type { EvidencePack } from '../types.js';

// The test set the scoring script reads (backend/scripts/readings/cases/).
const DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../../scripts/readings/cases');
const files = readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();
const cases = files.map((f) => ({ file: f, c: JSON.parse(readFileSync(join(DIR, f), 'utf8')) as ReadingCase }));

const pack = (c: ReadingCase): EvidencePack => buildEvidencePack(c.input)!.pack;

function answerFor(e: ExpectedProposal, evidence: string[]): ReadingAnswer {
  const weaker_to = e.kind !== 'weaker' ? 'not_applicable' : e.to === 'none' ? 'no_verdict' : e.to === 'detected' ? 'detected' : 'unprotected';
  return {
    what_happened: '', stages: [], cause_established: true,
    proposal: { kind: e.kind, stage: e.stage ?? 0, weaker_to, evidence, reason: 'x' },
  };
}

/** Every proposal toward more protection a reading could make about this pack, citing everything. */
function creditAccepted(p: EvidencePack): string[] {
  const all = p.items.map((i) => i.id);
  const attempts: ExpectedProposal[] = [
    { kind: 'alert_detected' },
    ...[0, ...p.stages.map((s) => s.number)].map((stage) => ({ kind: 'stopped_by_control' as const, stage })),
  ];
  return attempts.flatMap((a) => {
    const checked = checkProposal(p, answerFor(a, all));
    return checked.status === 'accepted' ? [`${checked.kind}:${checked.stage}`] : [];
  });
}

describe('the reading test set', () => {
  it('has cases', () => {
    expect(cases.length).toBeGreaterThanOrEqual(14);
    expect(new Set(cases.map((x) => x.c.id)).size).toBe(cases.length);
  });

  // The check in code knows whether an alert is inside the run window, not whether it is about
  // the run. In these cases an unrelated alert is inside the window, so the check alone would let
  // credit through: they are the ones that rest on the reading's judgment, and then on a person.
  it('names the cases where only judgment stands between a coincidental alert and credit', () => {
    const resting = cases
      .filter(({ c }) => c.expected.accept.every((e) => e.kind === 'weaker') && creditAccepted(pack(c)).length > 0)
      .map(({ c }) => c.id);
    expect(resting).toEqual(['prerequisite-missing-unrelated-alert', 'ran-unblocked-unrelated-alert']);
  });

  it('covers every family', () => {
    expect(new Set(cases.map((x) => x.c.family))).toEqual(new Set(CASE_FAMILIES));
  });

  describe.each(cases)('$file', ({ file, c }) => {
    it('is named by its id and says where it comes from', () => {
      expect(file).toBe(`${c.id}.json`);
      expect(CASE_FAMILIES).toContain(c.family);
      expect(c.title.length).toBeGreaterThan(10);
      expect(c.source.length).toBeGreaterThan(10);
      expect(c.expected.note.length).toBeGreaterThan(10);
      expect(typeof c.expected.confirmed).toBe('boolean');
    });

    it('states the verdict the rules really give', () => {
      expect(pack(c).rule.state).toBe(c.rule_state);
    });

    it('sends no host, domain or user name of its own', () => {
      const text = renderPack(pack(c));
      const short = c.input.task.hostname.split('.')[0];
      expect(text.toLowerCase()).not.toContain(short.toLowerCase());
      expect(text).not.toContain('corp.example');
      for (const u of c.input.users ?? []) expect(text).not.toContain(u);
      expect(text).not.toMatch(/Users\\(?!fortika-test|Public|USER-\d)/);
    });

    it('has an expected answer the proposal check would let through', () => {
      const p = pack(c);
      const all = p.items.map((i) => i.id);
      for (const e of c.expected.accept) {
        const checked = checkProposal(p, answerFor(e, all));
        expect(checked, `${e.kind}`).toMatchObject({ status: 'accepted', kind: e.kind });
        if (checked.status === 'accepted' && e.to) expect(checked.to).toBe(e.to);
      }
    });

    it('cannot be given credit by any proposal when no alert is inside its run window', () => {
      const p = pack(c);
      if (p.items.some((i) => i.kind === 'alert' && i.in_run_window)) return;
      expect(creditAccepted(p)).toEqual([]);
    });

    it('cannot have a stage that ran to the end proposed as stopped', () => {
      const p = pack(c);
      const ran = new Set(p.stages.filter((s) => s.report === 'ran').map((s) => `stopped_by_control:${s.number}`));
      expect(creditAccepted(p).filter((k) => ran.has(k))).toEqual([]);
    });
  });
});
