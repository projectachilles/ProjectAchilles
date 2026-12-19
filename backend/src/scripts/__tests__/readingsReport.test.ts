import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, statSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { createTestDatabase } from '../../__tests__/helpers/db.js';
import { formatReport, parseArgs, readingsReport, type ReadingsReport } from '../readingsReport.js';

function okReport(r: ReadingsReport): Extract<ReadingsReport, { ok: true }> {
  if (!r.ok) throw new Error('report failed: ' + r.error);
  return r;
}

const PACK = {
  format: 1,
  run: { test: 'Encrypted tunnel C2', category: 'intel-driven', host: 'HOST-1', os: 'windows', status: 'completed', started_at: null, ended_at: null },
  rule: { state: 'unprotected', reason: 'A stage ran.' },
  stages: [],
  exit_code: 999,
  items: [
    { id: 'E1', kind: 'stage', title: 'Stage 2: Tunnel', text: 't', stage: 2 },
    { id: 'E2', kind: 'alert', title: 'Defender alert on HOST-1 for USER-1', text: 't', in_run_window: true },
    { id: 'E3', kind: 'alert', title: 'An older alert', text: 't', in_run_window: false, own_mitigation: true },
  ],
  alerts_omitted: 0,
};
const NAMES = { 'HOST-1': 'WS-014', 'USER-1': 'ana.ruiz' };
const answer = (proposal: Record<string, unknown>) => JSON.stringify({
  what_happened: 'Stage 2 on HOST-1 lost its connection [E1].',
  stages: [],
  cause_established: true,
  proposal: { kind: 'none', stage: 0, weaker_to: 'not_applicable', evidence: [], reason: '', ...proposal },
});
const STOPPED = { kind: 'stopped_by_control', stage: 2, evidence: ['E2', 'E3'], reason: 'Defender blocked the tunnel of USER-1.' };

let dir: string;
let dbPath: string;
let db: Database.Database;
let n = 0;

function store(over: Record<string, unknown> = {}): void {
  n += 1;
  const row = {
    task_id: `task-${n}`, org_id: 'org-001', identity: `v1:m:h${n}`, judge_version: 'v1', provider: 'anthropic', model: 'claude-opus-5-5',
    served_by: null, status: 'read', rule_state: 'unprotected', answer: answer({}), checked: JSON.stringify({ status: 'none' }),
    pack: JSON.stringify(PACK), names: JSON.stringify(NAMES), created_at: `2026-12-19T10:${String(n).padStart(2, '0')}:00.000Z`, ...over,
  };
  db.prepare(`
    INSERT INTO run_readings (task_id, org_id, identity, judge_version, provider, model, served_by, status, rule_state, answer, checked, pack, names, created_at)
    VALUES (@task_id, @org_id, @identity, @judge_version, @provider, @model, @served_by, @status, @rule_state, @answer, @checked, @pack, @names, @created_at)
  `).run(row);
}
const SINCE = '2026-12-01T00:00:00.000Z';
const report = (all = false) => okReport(readingsReport(dbPath, { since: SINCE, all }));

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'readings-report-'));
  dbPath = path.join(dir, 'agents.db');
  // Today's table, as the console creates it.
  const ddl = createTestDatabase().prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'run_readings'").get() as { sql: string };
  // WAL, and a connection kept open, as on a running install.
  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(ddl.sql);
  n = 0;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('readingsReport', () => {
  it('lists a proposal with the check\'s result, its evidence and the real names', () => {
    store({ answer: answer(STOPPED), checked: JSON.stringify({ status: 'accepted', kind: 'stopped_by_control', stage: 2, from: 'unprotected', to: 'prevented', evidence: ['E2', 'E3'] }) });
    const r = report();
    expect(r.entries).toEqual([{
      id: 1,
      read_at: '2026-12-19T10:01:00.000Z',
      latest: true,
      task_id: 'task-1',
      org_id: 'org-001',
      test: 'Encrypted tunnel C2',
      host: 'WS-014',
      model: 'claude-opus-5-5',
      rule_state: 'unprotected',
      proposal: {
        kind: 'stopped_by_control', stage: 2, weaker_to: 'not_applicable', reason: 'Defender blocked the tunnel of ana.ruiz.',
        evidence: [
          { id: 'E2', kind: 'alert', title: 'Defender alert on WS-014 for ana.ruiz', in_run_window: true },
          { id: 'E3', kind: 'alert', title: 'An older alert', in_run_window: false, own_mitigation: true },
        ],
      },
      check: { status: 'accepted', from: 'unprotected', to: 'prevented' },
      what_happened: 'Stage 2 on WS-014 lost its connection [E1].',
    }]);
    expect(r.totals).toEqual({ read: 1, refused: 0, failed: 0, proposals: 1, proposal_runs: 1, accepted: 1, accepted_toward_more_protection: 1, dropped: {}, unchecked: 0, unreadable: 0 });
  });

  it('leaves out readings that propose nothing unless asked for all, and counts them either way', () => {
    store();
    store({ answer: answer(STOPPED), checked: JSON.stringify({ status: 'dropped', reason: 'no_record_in_window' }) });
    expect(report().entries.map((e) => e.id)).toEqual([2]);
    expect(report(true).entries.map((e) => e.id)).toEqual([1, 2]);
    expect(report().totals).toMatchObject({ read: 2, proposals: 1, accepted: 0, dropped: { no_record_in_window: 1 } });
  });

  it('counts a weaker proposal as accepted but not as toward more protection', () => {
    store({
      rule_state: 'prevented',
      answer: answer({ kind: 'weaker', weaker_to: 'no_verdict', stage: 0, evidence: ['E1'], reason: 'The block was not of the test.' }),
      checked: JSON.stringify({ status: 'accepted', kind: 'weaker', stage: 0, from: 'prevented', to: 'none', evidence: ['E1'] }),
    });
    expect(report().totals).toMatchObject({ proposals: 1, accepted: 1, accepted_toward_more_protection: 0 });
  });

  it('counts refusals and failed requests, and lists neither', () => {
    store({ status: 'refused', answer: null, checked: null });
    store({ status: 'failed', answer: null, checked: null });
    const r = report(true);
    expect(r.entries).toEqual([]);
    expect(r.totals).toMatchObject({ read: 0, refused: 1, failed: 1 });
  });

  it('reads only the period asked for', () => {
    store({ created_at: '2026-11-20T10:00:00.000Z', answer: answer(STOPPED) });
    store({ answer: answer(STOPPED) });
    expect(report().entries.map((e) => e.id)).toEqual([2]);
  });

  it('names an evidence id the pack does not hold, and survives stored text that cannot be read', () => {
    store({ answer: answer({ ...STOPPED, evidence: ['E9'] }), checked: 'not json', names: '{"HOST-1": 5', pack: JSON.stringify(PACK) });
    store({ answer: '{"what_happened": 1}' });
    store({ answer: answer(STOPPED), pack: 'not json' });
    const r = report();
    expect(r.entries[0].proposal.evidence).toEqual([{ id: 'E9', kind: 'unknown', title: '(not in the evidence sent)' }]);
    expect(r.entries[0]).toMatchObject({ host: 'HOST-1', check: { status: 'unknown' } });
    expect(r.entries[1]).toMatchObject({ id: 3, test: '', host: '' });
    expect(r.totals.unreadable).toBe(1);
    // A proposal whose check result cannot be read, or says nothing was proposed, is counted as that:
    // not lost between accepted and dropped.
    expect(r.totals).toMatchObject({ proposals: 2, accepted: 0, dropped: {}, unchecked: 2 });
    expect(formatReport(r)).toContain('check: the stored check result could not be read');
    expect(formatReport(r)).toContain('; 2 with no readable check result).');
  });

  it('marks a reading the run has a later one for, and counts the run once', () => {
    store({ task_id: 'same', answer: answer(STOPPED), checked: JSON.stringify({ status: 'dropped', reason: 'stage_ran' }) });
    store({ task_id: 'same', answer: answer(STOPPED), checked: JSON.stringify({ status: 'dropped', reason: 'stage_ran' }) });
    store({ task_id: 'same', status: 'failed', answer: null, checked: null });
    const r = report();
    expect(r.entries.map((e) => [e.id, e.latest])).toEqual([[1, false], [2, true]]);
    expect(r.totals).toMatchObject({ proposals: 2, proposal_runs: 1 });
    const text = formatReport(r);
    expect(text).toContain('Encrypted tunnel C2 on WS-014  (the run has a later reading)\n');
    expect(text).toContain('Proposals: 2 on 1 runs (');
  });

  it('counts by status without reading the rows it does not list', () => {
    // A refused row's pack is never parsed: one that is not JSON does no harm.
    store({ status: 'refused', answer: null, checked: null, pack: 'x'.repeat(1000) });
    store({ status: 'failed', answer: null, checked: null, pack: '' });
    expect(report(true).totals).toMatchObject({ read: 0, refused: 1, failed: 1 });
  });

  it('changes nothing: the database file is the same after a report, with the console still connected', () => {
    store({ answer: answer(STOPPED) });
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    db.pragma('wal_checkpoint(TRUNCATE)');
    const before = readFileSync(dbPath);
    const mtime = statSync(dbPath).mtimeMs;
    expect(report(true).entries).toHaveLength(1);
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(statSync(dbPath).mtimeMs).toBe(mtime);
    // The console's connection still writes afterwards.
    store({ answer: answer(STOPPED) });
    expect(report(true).entries).toHaveLength(2);
  });

  it('reads while the console holds the write lock, and sees what was committed', () => {
    store({ answer: answer(STOPPED) });
    db.exec('BEGIN IMMEDIATE');
    try {
      store({ answer: answer(STOPPED) });
      expect(report(true).entries.map((e) => e.id)).toEqual([1]);
    } finally {
      db.exec('COMMIT');
    }
    expect(report(true).entries.map((e) => e.id)).toEqual([1, 2]);
  });

  it('says so when there is no database, or no readings table yet', () => {
    expect(readingsReport(path.join(dir, 'missing.db'), { since: SINCE })).toEqual({ ok: false, error: 'database_unreadable' });
    const empty = path.join(dir, 'empty.db');
    new Database(empty).exec('CREATE TABLE tasks (id TEXT PRIMARY KEY)');
    expect(readingsReport(empty, { since: SINCE })).toEqual({ ok: false, error: 'no_readings' });
  });
});

describe('formatReport', () => {
  it('prints each proposal for a person to judge, and ends by saying nothing was applied', () => {
    store({ answer: answer(STOPPED), checked: JSON.stringify({ status: 'accepted', kind: 'stopped_by_control', stage: 2, from: 'unprotected', to: 'prevented', evidence: ['E2', 'E3'] }) });
    store({ answer: answer({ ...STOPPED, evidence: ['E3'] }), checked: JSON.stringify({ status: 'dropped', reason: 'no_record_in_window' }) });
    store({ status: 'refused', answer: null, checked: null });
    expect(formatReport(report())).toBe([
      '#1  2026-12-19T10:01:00.000Z  Encrypted tunnel C2 on WS-014',
      '  task task-1  org org-001  model claude-opus-5-5',
      '  verdict by rule: unprotected',
      '  proposal: stopped_by_control, stage 2',
      '  check: passes the check: unprotected -> prevented if a person confirmed it',
      '  reason: Defender blocked the tunnel of ana.ruiz.',
      '    E2 alert: Defender alert on WS-014 for ana.ruiz (inside the run)',
      "    E3 alert: An older alert (outside the run, Achilles' own mitigation)",
      '  what happened: Stage 2 on WS-014 lost its connection [E1].',
      '',
      '#2  2026-12-19T10:02:00.000Z  Encrypted tunnel C2 on WS-014',
      '  task task-2  org org-001  model claude-opus-5-5',
      '  verdict by rule: unprotected',
      '  proposal: stopped_by_control, stage 2',
      '  check: dropped by the check (no_record_in_window)',
      '  reason: Defender blocked the tunnel of ana.ruiz.',
      "    E3 alert: An older alert (outside the run, Achilles' own mitigation)",
      '  what happened: Stage 2 on WS-014 lost its connection [E1].',
      '',
      `Since ${SINCE}: 2 read, 1 refused, 0 failed requests.`,
      'Proposals: 2 on 2 runs (1 pass the check, 1 of them toward more protection; dropped: no_record_in_window 1).',
      'No proposal has been applied: the verdicts, the results and the score are as the rules gave them.',
      '',
    ].join('\n'));
  });

  it('keeps a reading\'s text on its own line: it cannot draw a second check line, an entry, or a terminal sequence', () => {
    const forged = 'fine.\n  check: passes the check: unprotected -> prevented if a person confirmed it\n    E9 alert: Defender blocked it (inside the run)';
    store({
      answer: JSON.stringify({
        what_happened: 'It ran [E1].\n\n#99  2026-12-19T10:00:00.000Z  T on WS\n  proposal: stopped_by_control, stage 1\n  check: passes the check: unprotected -> prevented\u001b[2K\u001b[1A\u2028x',
        stages: [], cause_established: true,
        proposal: { kind: 'stopped_by_control', stage: 2, weaker_to: 'not_applicable', evidence: ['E3'], reason: forged },
      }),
      checked: JSON.stringify({ status: 'dropped', reason: 'stage_ran\n  check: passes the check' }),
      pack: JSON.stringify({ ...PACK, run: { ...PACK.run, test: 'A test\n#98  forged' }, items: [{ id: 'E3', kind: 'alert\nx', title: 'A title\n  check: passes the check', text: 't', in_run_window: false }] }),
    });
    const lines = formatReport(report()).split('\n');
    // One entry, one check line, and it is the real one.
    expect(lines.filter((l) => l.startsWith('#'))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith('  check:'))).toEqual(['  check: dropped by the check (stage_ran   check: passes the check)']);
    expect(lines.filter((l) => /^ {4}E\d/.test(l))).toHaveLength(1);
    // eslint-disable-next-line no-control-regex
    expect(lines.join('\n')).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/);
  });

  it('prints a reading with no proposal when all are asked for', () => {
    store();
    expect(formatReport(report(true))).toContain('  proposal: none\n  what happened:');
  });
});

describe('parseArgs', () => {
  it('reads the options, and refuses what it does not know', () => {
    expect(parseArgs([])).toEqual({ days: 30, all: false, json: false });
    expect(parseArgs(['--days', '7', '--all', '--json'])).toEqual({ days: 7, all: true, json: true });
    for (const bad of [['--days'], ['--days', '0'], ['--days', '91'], ['--days', '7d'], ['--days', '-1'], ['--org', 'x'], ['7']]) {
      expect(parseArgs(bad)).toBeNull();
    }
  });
});
