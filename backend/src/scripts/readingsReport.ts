import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { parseAnswer } from '../services/readings/answer.js';
import { restoreNames } from '../services/readings/standIns.js';

// What the stored readings propose, for a person to read by hand: the console
// shows a reading's explanation and nothing of its proposal, so this is the
// one way to see them. Run inside the backend container:
//
//   node dist/scripts/readingsReport.js [--days 30] [--all] [--json]
//
// Read-only. It opens the database itself and never through getDatabase(), so
// no migration runs and no handle is kept. It prints real host and user names:
// its output is for the people who run the install, and is not to be shared.

export interface ReportEvidence { id: string; kind: string; title: string; in_run_window?: boolean; own_mitigation?: boolean }

export interface ReportEntry {
  id: number;
  read_at: string;
  /** False when the run has a later reading: this one was made on earlier evidence. */
  latest: boolean;
  task_id: string;
  org_id: string | null;
  test: string;
  host: string;
  model: string;
  /** The verdict by rule the reading was given. */
  rule_state: string;
  proposal: { kind: string; stage: number; weaker_to: string; reason: string; evidence: ReportEvidence[] };
  /** What the console's own check made of the proposal, as stored with the reading. */
  check: { status: string; reason?: string; from?: string; to?: string };
  what_happened: string;
}

export interface ReportTotals {
  read: number;
  refused: number;
  failed: number;
  /** Readings that propose a change. A run read more than once counts once per reading. */
  proposals: number;
  /** Runs with at least one such reading. */
  proposal_runs: number;
  accepted: number;
  /** Accepted, and toward more protection than the rules gave: the ones to read first. */
  accepted_toward_more_protection: number;
  dropped: Record<string, number>;
  /** Proposals whose stored check result could not be read back. */
  unchecked: number;
  /** Stored answers that could not be read back. */
  unreadable: number;
}

export type ReadingsReport =
  | { ok: true; since: string; entries: ReportEntry[]; totals: ReportTotals }
  | { ok: false; error: 'database_unreadable' | 'no_readings' | 'unexpected' };

export interface ReportOptions {
  /** Readings stored at or after this time (ISO). */
  since: string;
  /** Also list the readings that propose nothing. */
  all?: boolean;
}

interface Row {
  id: number; task_id: string; org_id: string | null; model: string; served_by: string | null;
  rule_state: string; answer: string | null; checked: string | null; pack: string; names: string; created_at: string; latest: number;
}

function json(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
const record = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/** One stored reading as an entry, counted into `totals`. Null for an answer that cannot be read back. */
function entryOf(row: Row, totals: ReportTotals, runs: Set<string>): ReportEntry | null {
  const answer = row.answer ? parseAnswer(row.answer) : null;
  if (!answer) {
    totals.unreadable += 1;
    return null;
  }
  const names = Object.fromEntries(Object.entries(record(json(row.names))).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
  const real = (s: string) => restoreNames(s, names);
  const pack = record(json(row.pack));
  const run = record(pack.run);
  const items = new Map((Array.isArray(pack.items) ? pack.items : []).map((i) => [text(record(i).id), record(i)]));
  const check = record(json(row.checked));
  const proposes = answer.proposal.kind !== 'none';
  if (proposes) {
    totals.proposals += 1;
    runs.add(row.task_id);
    if (check.status === 'accepted') {
      totals.accepted += 1;
      if (check.kind !== 'weaker') totals.accepted_toward_more_protection += 1;
    } else if (check.status === 'dropped') {
      const reason = text(check.reason) || 'unknown';
      totals.dropped[reason] = (totals.dropped[reason] ?? 0) + 1;
    } else {
      totals.unchecked += 1;
    }
  }
  return {
    id: row.id,
    read_at: row.created_at,
    latest: row.latest === 1,
    task_id: row.task_id,
    org_id: row.org_id,
    test: real(text(run.test)),
    host: real(text(run.host)),
    model: row.served_by || row.model,
    rule_state: row.rule_state,
    proposal: {
      kind: answer.proposal.kind,
      stage: answer.proposal.stage,
      weaker_to: answer.proposal.weaker_to,
      reason: real(answer.proposal.reason),
      evidence: answer.proposal.evidence.map((id) => {
        const item = items.get(id);
        if (!item) return { id, kind: 'unknown', title: '(not in the evidence sent)' };
        return {
          id, kind: text(item.kind), title: real(text(item.title)),
          ...(typeof item.in_run_window === 'boolean' ? { in_run_window: item.in_run_window } : {}),
          ...(item.own_mitigation === true ? { own_mitigation: true } : {}),
        };
      }),
    },
    check: {
      status: text(check.status) || 'unknown',
      ...(text(check.reason) ? { reason: text(check.reason) } : {}),
      ...(text(check.from) ? { from: text(check.from) } : {}),
      ...(text(check.to) ? { to: text(check.to) } : {}),
    },
    what_happened: real(answer.what_happened),
  };
}

export function readingsReport(dbPath: string, options: ReportOptions): ReadingsReport {
  let db: Database.Database | undefined;
  try {
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
    } catch {
      return { ok: false, error: 'database_unreadable' };
    }
    const totals: ReportTotals = {
      read: 0, refused: 0, failed: 0, proposals: 0, proposal_runs: 0, accepted: 0, accepted_toward_more_protection: 0, dropped: {}, unchecked: 0, unreadable: 0,
    };
    const entries: ReportEntry[] = [];
    const runs = new Set<string>();
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'run_readings'").get()) {
        return { ok: false, error: 'no_readings' };
      }
      const counts = db.prepare('SELECT status, COUNT(*) AS n FROM run_readings WHERE created_at >= ? GROUP BY status').all(options.since) as { status: string; n: number }[];
      for (const c of counts) {
        if (c.status === 'read' || c.status === 'refused' || c.status === 'failed') totals[c.status] = c.n;
      }
      // One row at a time: a row holds the whole pack that was sent.
      const rows = db.prepare(`
        SELECT r.id, r.task_id, r.org_id, r.model, r.served_by, r.rule_state, r.answer, r.checked, r.pack, r.names, r.created_at,
          r.id = (SELECT MAX(l.id) FROM run_readings l WHERE l.task_id = r.task_id AND l.status = 'read') AS latest
        FROM run_readings r WHERE r.created_at >= ? AND r.status = 'read' ORDER BY r.id
      `).iterate(options.since) as IterableIterator<Row>;
      for (const row of rows) {
        const entry = entryOf(row, totals, runs);
        if (entry && (entry.proposal.kind !== 'none' || options.all)) entries.push(entry);
      }
    } catch {
      return { ok: false, error: 'database_unreadable' };
    }
    totals.proposal_runs = runs.size;
    return { ok: true, since: options.since, entries, totals };
  } catch {
    return { ok: false, error: 'unexpected' };
  } finally {
    try { db?.close(); } catch { /* nothing to report */ }
  }
}

/**
 * Stored text on one line, with nothing a terminal acts on: a reading's text is
 * the model's, steered by test output and alert text, and a line break in it
 * could draw a second "check:" line or a whole entry that was never stored.
 */
const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();

const checkLine = (c: ReportEntry['check']): string => {
  if (c.status === 'accepted') return `passes the check: ${oneLine(c.from ?? '')} -> ${oneLine(c.to ?? '')} if a person confirmed it`;
  if (c.status === 'dropped') return `dropped by the check (${oneLine(c.reason ?? '')})`;
  return 'the stored check result could not be read';
};

/** The report as text for a terminal. */
export function formatReport(report: Extract<ReadingsReport, { ok: true }>): string {
  const t = report.totals;
  const lines: string[] = [];
  for (const e of report.entries) {
    lines.push(`#${e.id}  ${oneLine(e.read_at)}  ${oneLine(e.test)} on ${oneLine(e.host)}${e.latest ? '' : '  (the run has a later reading)'}`);
    lines.push(`  task ${oneLine(e.task_id)}${e.org_id ? `  org ${oneLine(e.org_id)}` : ''}  model ${oneLine(e.model)}`);
    lines.push(`  verdict by rule: ${oneLine(e.rule_state)}`);
    if (e.proposal.kind === 'none') {
      lines.push('  proposal: none');
    } else {
      const target = e.proposal.kind === 'weaker' ? ` to ${e.proposal.weaker_to}` : '';
      lines.push(`  proposal: ${e.proposal.kind}${target}${e.proposal.stage > 0 ? `, stage ${e.proposal.stage}` : ', the whole run'}`);
      lines.push(`  check: ${checkLine(e.check)}`);
      lines.push(`  reason: ${oneLine(e.proposal.reason)}`);
      for (const ev of e.proposal.evidence) {
        const flags = [
          ev.in_run_window === true ? 'inside the run' : ev.in_run_window === false ? 'outside the run' : '',
          ev.own_mitigation ? "Achilles' own mitigation" : '',
        ].filter(Boolean).join(', ');
        lines.push(`    ${oneLine(ev.id)} ${oneLine(ev.kind)}: ${oneLine(ev.title)}${flags ? ` (${flags})` : ''}`);
      }
    }
    lines.push(`  what happened: ${oneLine(e.what_happened)}`);
    lines.push('');
  }
  const dropped = Object.entries(t.dropped).sort(([a], [b]) => (a < b ? -1 : 1)).map(([reason, n]) => `${oneLine(reason)} ${n}`).join(', ');
  lines.push(`Since ${report.since}: ${t.read} read, ${t.refused} refused, ${t.failed} failed requests.`);
  lines.push(`Proposals: ${t.proposals} on ${t.proposal_runs} runs (${t.accepted} pass the check, ${t.accepted_toward_more_protection} of them toward more protection; dropped: ${dropped || 'none'}${t.unchecked > 0 ? `; ${t.unchecked} with no readable check result` : ''}).`);
  if (t.unreadable > 0) lines.push(`${t.unreadable} stored answers could not be read back.`);
  lines.push('No proposal has been applied: the verdicts, the results and the score are as the rules gave them.');
  return `${lines.join('\n')}\n`;
}

const MAX_DAYS = 90;

/** The command line: null for one this script does not know. */
export function parseArgs(argv: string[]): { days: number; all: boolean; json: boolean } | null {
  const out = { days: 30, all: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--all') out.all = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--days') {
      const raw = argv[i + 1] ?? '';
      const days = /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
      if (!(days >= 1 && days <= MAX_DAYS)) return null;
      out.days = days;
      i += 1;
    } else return null;
  }
  return out;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    process.stderr.write(`usage: readingsReport.js [--days 1..${MAX_DAYS}] [--all] [--json]\n`);
    process.exitCode = 2;
    return;
  }
  const since = new Date(Date.now() - args.days * 24 * 3_600_000).toISOString();
  const report = readingsReport(path.join(os.homedir(), '.projectachilles', 'agents.db'), { since, all: args.all });
  if (!report.ok) {
    process.stderr.write(`${report.error}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(args.json ? `${JSON.stringify(report)}\n` : formatReport(report));
}

// Node resolves symlinks in import.meta.url but not in argv[1]: compare real paths.
// Never throws at import time (no argv[1], a path that no longer exists).
function isEntryPoint(): boolean {
  try {
    const entry = process.argv[1];
    if (entry === undefined) return false;
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) main();
