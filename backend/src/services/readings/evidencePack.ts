// The evidence pack: everything a reading may use about one run, as numbered
// items a reading cites (E1, E2, …).
//
// Pure: the caller collects the task, its result documents and the host's
// alerts. The rule verdict in the pack is `judgeTask`'s, the one the campaign
// matrix and the Finished email use.
//
// Order of work, and why:
//   1. Read the input as untrusted: wrong types become empty, one-line fields
//      lose their line breaks (a title cannot add a line of its own to an item).
//   2. Decide the facts in code: stage reports, the run window, which alerts
//      are inside it, which alerts are kept.
//   3. Replace names by stand-ins in every text.
//   4. Only then cut texts to size, so a cut never leaves half a name behind.

import { createHash } from 'crypto';
import { DEFAULT_EXECUTION_TIMEOUT_S, RUN_START_GRACE_MS, boundedRunStart } from '../agent/runStart.js';
import { judgeTask } from '../notices/finishedFindings.js';
import { exitMeaning } from '../outcomes/verdict.js';
import { EDR_VENDORS } from '../outcomes/vendors.js';
import { getSourceField } from '../reports/stageOutcome.js';
import { MAX_NAME_LENGTH, StandIns } from './standIns.js';
import type {
  AlertInput, EvidencePack, PackItem, PackStage, ReadingInput, RuleState, StageReport,
} from './types.js';

/** Alerts in a pack at most; those inside the run window come first. */
export const MAX_ALERTS = 25;
/** Stages described in full at most; the rest keep their exit code in `stages`. */
export const MAX_STAGE_ITEMS = 24;
const STDOUT_HEAD = 1_500;
const STDOUT_TAIL = 4_500;
const STDERR_TAIL = 2_000;
const LINE = 300;
const STAGE_TEXT = 600;
const ALERT_DESCRIPTION = 400;
const ALERT_LIST = 12;
// Lines of an alert item that `weighedHash` reads or leaves out: written and matched from here, so the two cannot drift.
const ACTIVITY_LINE = 'Activity: ';
const ACTION_LINE = 'Action the EDR recorded: ';
const moreItemsLine = (n: number) => `- (${n} more items)`;
const MORE_ITEMS_LINE = /^- \(\d+ more items\)$/;

/**
 * A text is read this many times its shown size before names are replaced. A
 * stand-in is at least 6 characters and a name at most MAX_NAME_LENGTH, so what
 * is shown never reaches the place where the raw text was cut.
 */
const RAW_FACTOR = Math.ceil(MAX_NAME_LENGTH / 6) + 7;
/** A file name, path or host name longer than this is not shown at all. */
const TOKEN_MAX = 1_024;

/** Slack on both ends of the run, as the EDR passes use (`RUN_WINDOW_SLACK_MS`). */
const WINDOW_SLACK_MS = 60_000;
/** A file item, or an alert with no activity time, counts by when it was added, up to this long after the run. */
const ADDED_TAIL_MS = 30 * 60_000;
/**
 * A task that failed with no result is timed by the server (pick-up to
 * failure). The watchdog fails it some minutes after the agent went quiet, so
 * the window may be this much longer than the task's own time limit.
 */
const FAILED_TASK_SLACK_MS = 15 * 60_000;
/** Vendors send year-1 placeholders for a time they do not have. */
const EARLIEST_REAL_TIME_MS = Date.UTC(2000, 0, 1);

const PROTECTED_CODES = new Set([105, 126, 127]);

// ── Reading untrusted input ──────────────────────────────────────────────────

/** A one-line field: a string, its white space collapsed, bounded before any pattern reads it. */
function line(v: unknown, shown = LINE): string {
  if (typeof v !== 'string') return '';
  return v.slice(0, shown * RAW_FACTOR).replace(/\s+/g, ' ').trim();
}

/** A file name, path, host name or id: shown whole or not at all. */
function token(v: unknown): string {
  if (typeof v !== 'string') return '';
  const t = v.replace(/\s+/g, ' ').trim();
  return t.length > TOKEN_MAX ? '(left out: too long)' : t;
}

function tokens(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map(token).filter(Boolean))].sort();
}

/** Multi-line text (test output): the start and the end of it, bounded. */
function block(v: unknown, head: number, tail: number): { text: string; leftOut: number } {
  if (typeof v !== 'string') return { text: '', leftOut: 0 };
  const t = v.trim();
  const max = (head + tail) * RAW_FACTOR;
  if (t.length <= max) return { text: t, leftOut: 0 };
  return { text: `${t.slice(0, head * RAW_FACTOR)}\n${t.slice(-tail * RAW_FACTOR)}`, leftOut: t.length - max };
}

/** A time with no zone: SQLite's `datetime('now')` form, or an ISO time cut short. Both are UTC here. */
const NO_ZONE = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/;

function timeMs(v: unknown): number | null {
  if (typeof v !== 'string' || v === '' || v.length > 64) return null;
  // Without a zone `Date.parse` would read the time in the server's own zone.
  const ms = Date.parse(NO_ZONE.test(v) ? `${v.replace(' ', 'T')}Z` : v);
  return Number.isFinite(ms) && ms >= EARLIEST_REAL_TIME_MS ? ms : null;
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const isoOr = (ms: number | null, other: string) => iso(ms) ?? other;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// ── Facts decided in code ────────────────────────────────────────────────────

export function stageReport(exitCode: number, skipped: boolean): StageReport {
  if (skipped || exitCode === 0) return 'skipped';
  if (exitCode === 101) return 'ran';
  if (PROTECTED_CODES.has(exitCode)) return 'blocked';
  return 'did_not_complete';
}

function describeExit(code: number, bundleStage: boolean): string {
  if (code === 101) return 'the attack step ran to the end and nothing blocked it';
  if (PROTECTED_CODES.has(code)) return 'the test itself saw the step blocked';
  if (code === 0 && bundleStage) return 'skipped';
  if (code === -1) return 'the run failed before the test reported';
  return exitMeaning(code);
}

const REPORT_WORDS: Record<StageReport, string> = {
  ran: 'ran unblocked',
  blocked: 'blocked',
  did_not_complete: 'did not complete',
  skipped: 'skipped',
};

/** The EDR flags the enrichment pass wrote on one result document, in words. */
function edrFlagsText(doc: Record<string, unknown> | undefined): string {
  if (!isRecord(doc)) return 'no result document';
  const parts: string[] = [];
  for (const v of EDR_VENDORS) {
    const flag = (kind: string) => getSourceField(doc, `f0rtika.${v.key}_${kind}`);
    const seen: string[] = [];
    if (flag('stage_detected') === true) seen.push('an alert names this stage');
    else if (flag('detected') === true) seen.push('an alert names the test');
    if (flag('stage_prevented') === true || flag('prevented') === true) seen.push('recorded as prevented');
    const action = line(flag('prevention_action'), 40).slice(0, 40);
    if (action) seen.push(`action ${action}`);
    if (seen.length > 0) parts.push(`${v.name}: ${seen.join(', ')}`);
  }
  return parts.length > 0 ? parts.join('; ') : 'none';
}

function ruleStateOf(state: string): RuleState {
  return state === 'protected' || state === 'prevented' || state === 'detected' || state === 'unprotected' ? state : 'none';
}

interface Window { startMs: number; endMs: number }

/**
 * The run's window, or null when it cannot be trusted. With no window no alert
 * is inside the run, so no proposal toward more protection passes the check.
 *
 * A result's times are the agent's: the start is held to the task's own time
 * limit by `boundedRunStart`, the rule the result documents follow, because a
 * start long before the end would put an old alert of the same test inside the
 * run. A task that failed with no result has the server's times.
 */
function runWindowOf(input: ReadingInput): Window | null {
  const { task } = input;
  const result = isRecord(input.result) ? input.result : null;
  const timeout = typeof task.execution_timeout === 'number' && Number.isFinite(task.execution_timeout) && task.execution_timeout > 0
    ? task.execution_timeout
    : DEFAULT_EXECUTION_TIMEOUT_S;

  if (result && (result.started_at || result.completed_at)) {
    const start = timeMs(result.started_at);
    const end = timeMs(result.completed_at);
    if (start === null || end === null) return null;
    return boundedRunStart(iso(start), iso(end), timeout) === undefined ? null : { startMs: start, endMs: end };
  }
  const start = timeMs(task.assigned_at);
  const end = timeMs(task.completed_at);
  if (start === null || end === null || start > end) return null;
  if (end - start > timeout * 1000 + RUN_START_GRACE_MS + FAILED_TASK_SLACK_MS) return null;
  return { startMs: start, endMs: end };
}

/**
 * Whether an alert's own times put it inside the run. Decided here, never by
 * the model, and by a time the alert reports, never by a span that merely
 * covers the run: an alert stays open for days and a span from last week to
 * next week says nothing about this run.
 *
 *  - With evidence items that carry times, one of them must be of the run: a
 *    process by its start, a file (or a process with no start) by when the
 *    vendor added it, up to 30 minutes after the run. The same rule as
 *    `edr/runEvidence.ts`.
 *  - Else the first or the last activity must fall inside the run.
 *  - Else the alert's creation, up to 30 minutes after the run.
 */
export function alertInRunWindow(alert: AlertInput, window: Window | null): boolean {
  if (!window || !isRecord(alert)) return false;
  const from = window.startMs - WINDOW_SLACK_MS;
  const to = window.endMs + WINDOW_SLACK_MS;
  const addedTo = window.endMs + ADDED_TAIL_MS;

  const timed = (Array.isArray(alert.items) ? alert.items : [])
    .filter(isRecord)
    .map((i) => ({ started: i.kind === 'process' ? timeMs(i.started_at) : null, added: timeMs(i.added_at) }))
    .filter((i) => i.started !== null || i.added !== null);
  if (timed.length > 0) {
    return timed.some((i) => (i.started !== null
      ? i.started >= from && i.started <= to
      : i.added! >= from && i.added! <= addedTo));
  }

  const ends = [timeMs(alert.first_activity_at), timeMs(alert.last_activity_at)].filter((t): t is number => t !== null);
  if (ends.length > 0) return ends.some((t) => t >= from && t <= to);

  const created = timeMs(alert.created_at);
  return created !== null && created >= from && created <= addedTo;
}

const alertTime = (a: AlertInput) => timeMs(a.first_activity_at) ?? timeMs(a.created_at) ?? Number.MAX_SAFE_INTEGER;

// ── The texts of the pack, before names are replaced ─────────────────────────

interface StageTexts { controlId: string; name: string; techniques: string[]; description: string; said: string }

interface AlertTexts {
  vendor: string; title: string; source: string; severity: string; category: string; action: string;
  techniques: string[]; hostnames: string[]; files: string[]; description: string;
  items: Array<{ kind: string; file: string; path: string; parent: string; verdict: string; action: string }>;
}

interface Texts {
  testName: string; category: string; techniques: string[]; tactics: string[]; host: string; os: string;
  status: string; error: string; reason: string; stdout: string; stderr: string;
  stages: StageTexts[];
  alerts: AlertTexts[];
}

/** Every string in a value, through `fn`. Keys and other values are kept. */
function mapStrings<T>(value: T, fn: (s: string) => string): T {
  if (typeof value === 'string') return fn(value) as T;
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn)) as T;
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)])) as T;
  return value;
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)} [… ${text.length - max} characters left out]`;
}

function headAndTail(text: string, head: number, tail: number, alreadyLeftOut: number): string {
  if (text.length <= head + tail) return text;
  const leftOut = text.length - head - tail + alreadyLeftOut;
  return `${text.slice(0, head)}\n[… ${leftOut} characters left out …]\n${text.slice(-tail)}`;
}

export interface BuiltPack {
  pack: EvidencePack;
  /** Stand-in → real name. Stays on the install; never sent. */
  names: Record<string, string>;
}

/**
 * Build the pack for one attack-test run. Null for a cyber-hygiene bundle:
 * nothing in one is blocked or runs, so there is nothing for a reading to weigh.
 */
export function buildEvidencePack(input: ReadingInput): BuiltPack | null {
  const { task } = input;
  const result = isRecord(input.result) ? input.result : null;
  if (task.category === 'cyber-hygiene') return null;
  const edrDocs = isRecord(input.edrDocs) ? input.edrDocs : {};

  // The verdict by rule, on the input as it is.
  const edr = { status: input.edrStatus, docs: new Map(Object.entries(edrDocs)) };
  const judged = judgeTask({ id: task.id, status: task.status, category: task.category, result: input.result }, edr);
  const ruleState = ruleStateOf(judged.state);
  const taskError = line(task.error);

  // Stages: the controls the shared rule counts (`controlsOf`), so the two lists line up.
  const rawControls: unknown = task.status === 'completed' ? result?.bundle_results?.controls : undefined;
  const controls = (Array.isArray(rawControls) ? rawControls : [])
    .filter((c): c is Record<string, unknown> & { control_id: string; exit_code: number } =>
      isRecord(c) && typeof c.control_id === 'string' && typeof c.exit_code === 'number');
  const stages = controls.map((c, i) => ({
    number: i + 1,
    exit_code: c.exit_code,
    report: stageReport(c.exit_code, c.skipped === true),
    ruleOutcome: judged.verdict?.stages[i]?.outcome ?? null,
    flags: edrFlagsText(edrDocs[`${task.id}::${c.control_id}`]),
  }));
  const exitCode = typeof result?.exit_code === 'number' ? result.exit_code : null;
  const window = runWindowOf(input);

  // Alerts: those inside the run first when there are too many, then in time order.
  const byTime = (x: { a: AlertInput }, y: { a: AlertInput }) =>
    alertTime(x.a) - alertTime(y.a) || (String(x.a.id) < String(y.a.id) ? -1 : 1);
  const allAlerts = (Array.isArray(input.alerts) ? input.alerts : []).filter(isRecord) as unknown as AlertInput[];
  const kept = allAlerts
    .map((a) => ({ a, inWindow: alertInRunWindow(a, window) }))
    .sort((x, y) => Number(y.inWindow) - Number(x.inWindow) || byTime(x, y))
    .slice(0, MAX_ALERTS)
    .sort(byTime);

  const stdout = block(result?.stdout, STDOUT_HEAD, STDOUT_TAIL);
  const stderr = block(result?.stderr, 0, STDERR_TAIL);
  const strings = (v: unknown, max: number) => (Array.isArray(v) ? v : []).slice(0, max).map((s) => line(s, 60)).filter(Boolean);

  const raw: Texts = {
    testName: line(task.test_name),
    category: line(task.category, 60),
    techniques: strings(task.techniques, 40),
    tactics: strings(task.tactics, 40),
    host: token(task.hostname),
    os: line(result?.os, 40),
    status: line(task.status, 40),
    error: taskError,
    reason: line(judged.verdict?.reason ?? (taskError ? `No result. ${taskError}` : 'No result.'), STAGE_TEXT),
    stdout: stdout.text,
    stderr: stderr.text,
    stages: controls.slice(0, MAX_STAGE_ITEMS).map((c) => ({
      controlId: token(c.control_id),
      name: line(c.control_name),
      techniques: strings(c.techniques, 40),
      description: line(c.description, STAGE_TEXT),
      said: line([...new Set([c.details, c.error_message, c.actual]
        .filter((s): s is string => typeof s === 'string' && s.trim() !== ''))].join(' | '), STAGE_TEXT),
    })),
    alerts: kept.map(({ a }) => ({
      vendor: line(a.vendor, 40),
      title: line(a.title),
      source: line(a.source, 80),
      severity: line(a.severity, 40),
      category: line(a.category, 80),
      action: line(a.prevention_action, 40),
      techniques: strings(a.techniques, ALERT_LIST),
      hostnames: tokens(a.hostnames).slice(0, ALERT_LIST),
      files: [...new Set([...tokens(a.files), ...tokens(a.paths)])].slice(0, ALERT_LIST),
      description: line(a.description, ALERT_DESCRIPTION),
      items: (Array.isArray(a.items) ? a.items : []).filter(isRecord).slice(0, ALERT_LIST).map((i) => ({
        kind: line(i.kind, 40), file: token(i.file), path: token(i.path), parent: token(i.parent),
        verdict: line(i.verdict, 40), action: line(i.action, 40),
      })),
    })),
  };

  // Stand-ins. Known names first, in an order the evidence fixes (the run's host is always
  // HOST-1; alerts in the order they are shown), then what the texts themselves name.
  const names = new StandIns();
  names.addHost(raw.host);
  names.addHost(token(result?.hostname));
  for (const a of raw.alerts) for (const h of a.hostnames) names.addHost(h);
  for (const t of tokens(input.tenantIds)) names.addTenant(t);
  for (const u of tokens(input.users)) names.addUser(u);
  mapStrings(raw, (s) => { names.learn(s); return s; });
  const t = mapStrings(raw, (s) => names.apply(s));

  // From here on every text has its stand-ins, and is cut to size.
  const items: Array<Omit<PackItem, 'id'>> = [];
  const list = (values: string[]) => values.map((v) => cut(v, LINE)).join(', ');

  items.push({
    kind: 'test',
    title: 'The test and the run',
    text: [
      `Test: ${cut(t.testName, LINE)}`,
      t.category ? `Category: ${cut(t.category, 60)}` : '',
      t.techniques.length > 0 ? `Techniques: ${list(t.techniques)}` : '',
      t.tactics.length > 0 ? `Tactics: ${list(t.tactics)}` : '',
      `Host: ${cut(t.host, LINE)}${t.os ? ` (${cut(t.os, 40)})` : ''}`,
      `Task status: ${cut(t.status, 40)}`,
      t.error ? `Task error: ${cut(t.error, LINE)}` : '',
      window ? `Run: ${iso(window.startMs)} to ${iso(window.endMs)}` : 'Run times: unknown, so no alert counts as inside the run',
      stages.length === 0 && exitCode !== null ? `Exit code: ${exitCode} (${describeExit(exitCode, false)})` : '',
      stages.length > 0 ? `Stages: ${stages.map((s) => `${s.number} ${REPORT_WORDS[s.report]} (exit ${s.exit_code})`).join('; ')}` : '',
      'Exit codes in this test library: 101 the step ran and was not blocked; 105, 126 and 127 the test saw it blocked; '
        + '999 the step did not complete and the test did not establish why; 0 on a stage means skipped; 260 the binary was blocked before it started.',
    ].filter(Boolean).join('\n'),
  });

  t.stages.forEach((c, i) => {
    const s = stages[i];
    items.push({
      kind: 'stage',
      stage: s.number,
      title: `Stage ${s.number} (${cut(c.controlId, 80)})${c.name ? `: ${cut(c.name, LINE)}` : ''}`,
      text: [
        `Exit code: ${s.exit_code} (${describeExit(s.exit_code, true)})`,
        `What the test reported: ${REPORT_WORDS[s.report]}`,
        s.ruleOutcome ? `What the rules made of it: ${s.ruleOutcome}` : '',
        `EDR flags on this stage: ${s.flags}`,
        c.techniques.length > 0 ? `Techniques: ${list(c.techniques)}` : '',
        c.description ? `What the stage does: ${cut(c.description, STAGE_TEXT)}` : '',
        c.said ? `What the stage said: ${cut(c.said, STAGE_TEXT)}` : '',
      ].filter(Boolean).join('\n'),
    });
  });

  if (result?.compacted_at) {
    items.push({ kind: 'stdout', title: 'Test output', text: 'The output was removed by the retention job.' });
  } else {
    items.push({
      kind: 'stdout',
      title: 'Test output (stdout)',
      text: t.stdout ? headAndTail(t.stdout, STDOUT_HEAD, STDOUT_TAIL, stdout.leftOut) : 'No output.',
    });
    if (t.stderr) {
      const cutOff = t.stderr.length > STDERR_TAIL || stderr.leftOut > 0;
      items.push({ kind: 'stderr', title: 'Test errors (stderr)', text: cutOff ? `[…]\n${t.stderr.slice(-STDERR_TAIL)}` : t.stderr });
    }
  }

  items.push({
    kind: 'rule_verdict',
    title: 'Verdict by rule',
    text: [
      `Verdict: ${ruleState === 'none' ? 'no verdict' : ruleState}`,
      `Reason: ${cut(t.reason, STAGE_TEXT)}`,
      stages.length === 0 ? `EDR flags on the result: ${edrFlagsText(edrDocs[task.id])}` : '',
      input.edrStatus === 'ok' ? '' : `EDR results: ${input.edrStatus === 'unavailable' ? 'could not be read' : 'no EDR connected'}`,
    ].filter(Boolean).join('\n'),
  });

  kept.forEach(({ a, inWindow }, n) => {
    const x = t.alerts[n];
    const ownMitigation = a.achilles_mitigated === true;
    const rawItems = (Array.isArray(a.items) ? a.items : []).filter(isRecord);
    const lines = [`EDR: ${x.vendor || 'unknown'}`];
    const meta = [
      x.source ? `source ${cut(x.source, 80)}` : '',
      x.severity ? `severity ${cut(x.severity, 40)}` : '',
      x.category ? `category ${cut(x.category, 80)}` : '',
    ].filter(Boolean).join(', ');
    if (meta) lines.push(`Details: ${meta}`);
    lines.push(`Created: ${isoOr(timeMs(a.created_at), 'unknown')}`);
    const first = timeMs(a.first_activity_at);
    const last = timeMs(a.last_activity_at);
    if (first !== null || last !== null) lines.push(`${ACTIVITY_LINE}first ${isoOr(first, 'unknown')}, last ${isoOr(last, 'unknown')}`);
    lines.push(`Inside the run window: ${inWindow ? 'yes' : 'no'}`);
    lines.push(`${ACTION_LINE}${x.action ? cut(x.action, 40) : 'none'}${ownMitigation ? ' (taken by Achilles afterwards, not the EDR\'s own response)' : ''}`);
    if (x.techniques.length > 0) lines.push(`Techniques: ${list(x.techniques)}`);
    if (x.hostnames.length > 0) lines.push(`Hosts: ${list(x.hostnames)}`);
    if (x.items.length > 0) {
      lines.push('Evidence items:');
      x.items.forEach((i, k) => {
        const started = timeMs(rawItems[k].started_at);
        const added = timeMs(rawItems[k].added_at);
        lines.push(`- ${[
          i.kind ? cut(i.kind, 40) : 'item',
          i.file ? `file ${cut(i.file, LINE)}` : 'no file named',
          i.path ? `at ${cut(i.path, LINE)}` : '',
          i.parent ? `started by ${cut(i.parent, LINE)}` : '',
          started !== null ? `started ${iso(started)}` : '',
          added !== null ? `added to the alert ${iso(added)}` : '',
          i.verdict ? `verdict ${cut(i.verdict, 40)}` : '',
          i.action ? `action ${cut(i.action, 40)}` : '',
        ].filter(Boolean).join(', ')}`);
      });
      if (rawItems.length > ALERT_LIST) lines.push(moreItemsLine(rawItems.length - ALERT_LIST));
    } else {
      lines.push(x.files.length > 0 ? `Files: ${list(x.files)}` : 'Files: none named');
    }
    if (x.description) lines.push(`Description: ${cut(x.description, ALERT_DESCRIPTION)}`);
    items.push({
      kind: 'alert',
      title: `EDR alert: ${x.title ? cut(x.title, LINE) : '(no title)'}`,
      text: lines.join('\n'),
      in_run_window: inWindow,
      ...(ownMitigation ? { own_mitigation: true } : {}),
    });
  });

  const packStages: PackStage[] = stages.map((s, i) => ({
    number: s.number,
    // Past MAX_STAGE_ITEMS a stage has no item; its id is then shown as a number only.
    control_id: i < t.stages.length ? cut(t.stages[i].controlId, 80) : `stage-${s.number}`,
    exit_code: s.exit_code,
    report: s.report,
  }));

  const pack: EvidencePack = {
    format: 1,
    run: {
      test: cut(t.testName, LINE),
      category: t.category ? cut(t.category, 60) : null,
      host: cut(t.host, LINE),
      os: t.os ? cut(t.os, 40) : null,
      status: cut(t.status, 40),
      started_at: iso(window?.startMs ?? null),
      ended_at: iso(window?.endMs ?? null),
    },
    rule: { state: ruleState, reason: cut(t.reason, STAGE_TEXT) },
    stages: packStages,
    exit_code: exitCode,
    items: items.map((i, n) => ({ ...i, id: `E${n + 1}` })),
    alerts_omitted: Math.max(0, allAlerts.length - MAX_ALERTS),
  };
  return { pack, names: names.table() };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical((value as Record<string, unknown>)[k])]));
  }
  return value;
}

/** One reading per set of evidence: the same pack always hashes the same. */
export function packHash(pack: EvidencePack): string {
  return createHash('sha256').update(JSON.stringify(canonical(pack))).digest('hex');
}

/**
 * The hash a new reading is owed for: the pack less what changes without the
 * run's evidence changing. An EDR alert stays open for days and keeps gaining
 * activity and items from later runs on the host, so:
 * - an alert outside the run window counts by its title, its action and its
 *   flags only (it can earn no credit; moving into the window changes the flag);
 * - an alert inside it counts in full, less its last-activity line and its
 *   count of items not shown;
 * - the count of alerts left out does not count.
 * `packHash` stays the hash of everything that was sent.
 */
export function weighedHash(pack: EvidencePack): string {
  const items = pack.items.map((item) => {
    if (item.kind !== 'alert') return item;
    const lines = item.text.split('\n');
    if (item.in_run_window !== true) {
      return {
        id: item.id, kind: item.kind, title: item.title, in_run_window: false, own_mitigation: item.own_mitigation === true,
        text: lines.filter((l) => l.startsWith(ACTION_LINE)).join('\n'),
      };
    }
    return { ...item, text: lines.filter((l) => !l.startsWith(ACTIVITY_LINE) && !MORE_ITEMS_LINE.test(l)).join('\n') };
  });
  const weighed: Record<string, unknown> = { ...pack, items };
  delete weighed.alerts_omitted;
  return createHash('sha256').update(JSON.stringify(canonical(weighed))).digest('hex');
}

/** Test output is untrusted text: it must not be able to close its own block or open another. */
const inert = (text: string) => text.replace(/<(\/?)evidence/gi, '<$1 evidence');

/** The pack as the text a reading is asked about. */
export function renderPack(pack: EvidencePack): string {
  const out: string[] = [];
  out.push(`Run of "${inert(pack.run.test)}" on ${inert(pack.run.host)}.`);
  out.push(`Verdict by rule: ${pack.rule.state === 'none' ? 'no verdict' : pack.rule.state}.`);
  if (pack.alerts_omitted > 0) out.push(`${pack.alerts_omitted} more alerts on the host are not shown.`);
  out.push('');
  for (const item of pack.items) {
    out.push(`<evidence id="${item.id}" kind="${item.kind}">`);
    out.push(inert(item.title));
    out.push(inert(item.text));
    out.push('</evidence>');
    out.push('');
  }
  return out.join('\n').trimEnd();
}
