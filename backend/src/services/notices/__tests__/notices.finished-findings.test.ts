import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type Database from 'better-sqlite3';
import { createTestDatabase, insertTestAgent, insertTestTask } from '../../../__tests__/helpers/db.js';
import type { Advice } from '../finishedFindings.js';
import type { RiskAcceptance } from '../../risk-acceptance/risk-acceptance.service.js';
import type { TaskResult } from '../../../types/agent.js';

let testDb: Database.Database;

vi.mock('../../agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/database.js')>()),
  getDatabase: () => testDb,
}));
vi.mock('../../agent/test-catalog.service.js', () => ({ getTestMetadata: () => null }));

// Settings are read from a real integrations.json under a temp HOME.
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os');
  const home = `${actual.tmpdir()}/pa-notices-finished-findings-${process.pid}`;
  const overrides = { homedir: () => home };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

type EdrAnswer = { status: 'ok' | 'unavailable' | 'not_configured'; docs: Map<string, Record<string, unknown>> };

const { mockSendMail, mockFetchEdrDocs, mockReadAdvice, mockCreateAdviceReader, mockGetAcceptances, esConfigured, edrOn } = vi.hoisted(() => {
  const readAdvice = vi.fn((_uuid: string, _techniques: string[]): Advice | null => null);
  return {
    mockSendMail: vi.fn(),
    mockFetchEdrDocs: vi.fn(async (_ids: string[]): Promise<EdrAnswer> => ({ status: 'not_configured', docs: new Map() })),
    mockReadAdvice: readAdvice,
    mockCreateAdviceReader: vi.fn(() => readAdvice),
    mockGetAcceptances: vi.fn(async (_names: string[], _org?: string, _options?: { createIndex?: boolean }): Promise<Record<string, RiskAcceptance[]>> => ({})),
    esConfigured: { value: false },
    edrOn: { value: false },
  };
});

vi.mock('../../outcomes/edr.js', () => ({ fetchEdrDocs: mockFetchEdrDocs }));
// Whether the server counts a person's confirmations (off in this release; one test switches it on).
const confirming = vi.hoisted(() => ({ on: false }));
vi.mock('../../readings/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../readings/config.js')>()),
  confirmationAvailable: () => confirming.on,
  overridesHonoured: () => confirming.on,
}));
vi.mock('../../edr/edr-configured.js', () => ({
  isAnyEdrConfigured: () => edrOn.value,
  agentKillVendorIndices: () => (edrOn.value ? [{ vendor: 'sentinelone', index: 'achilles-sentinelone' }] : []),
}));
vi.mock('../guidanceLookup.js', () => ({
  createAdviceReader: mockCreateAdviceReader,
  orderForAdvice: (t: string[]) => t,
  setGuidanceRoots: () => {},
}));
vi.mock('../../risk-acceptance/risk-acceptance.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../risk-acceptance/risk-acceptance.service.js')>()),
  RiskAcceptanceService: vi.fn(function () {
    return { getAcceptancesForControls: mockGetAcceptances };
  }),
}));
vi.mock('../../analytics/settings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../analytics/settings.js')>()),
  SettingsService: vi.fn(function () {
    return { isConfigured: () => esConfigured.value, getSettings: () => ({}) };
  }),
}));
vi.mock('../../analytics/sharedClient.js', () => ({ getSharedEsClient: () => ({}) }));
vi.mock('../../alerts/email.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../alerts/email.service.js')>()),
  sendMail: mockSendMail,
}));
vi.mock('../../alerts/slack.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../alerts/slack.service.js')>()),
  sendSlackText: vi.fn(async () => true),
}));
// The real reads, watched: the switch-off email must not read any earlier result.
vi.mock('../notices.repo.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../notices.repo.js')>();
  return { ...actual, listEarlierResults: vi.fn(actual.listEarlierResults) };
});

const repo = await import('../notices.repo.js');
const { processNotices, tasksUiUrl } = await import('../notices.service.js');
const { reasonOf } = await import('../finishedRun.js');
const { buildFinishedEmail } = await import('../render.js');
const { runTag } = await import('../window.js');
const { consoleUrl } = await import('../../shared/consoleUrl.js');
const listEarlierResults = vi.mocked(repo.listEarlierResults);

const NOW = new Date('2026-12-08T12:00:00.000Z');
const MIN = 60_000;
const ORG = 'org-001';
const RECIPIENTS = ['soc@example.test'];
const SETTINGS_DIR = path.join(os.homedir(), '.projectachilles');

const RANSOM = 'aaaaaaaa-0000-4000-8000-000000000001';
const CRED = 'aaaaaaaa-0000-4000-8000-000000000002';
const LATERAL = 'aaaaaaaa-0000-4000-8000-000000000003';
const NAMES: Record<string, string> = { [RANSOM]: 'Ransomware chain', [CRED]: 'Credential dump', [LATERAL]: 'Lateral chain' };

const RUN_CREATED = '2026-12-08 09:00:00';
const RUN_ASSIGNED = '2026-12-08 09:05:00';
/** More than 10 minutes before NOW: no settle wait. */
const RUN_DONE = '2026-12-08 09:30:00';

const HOSTS: Record<string, string> = { 'agent-001': 'WS-014', 'agent-002': 'SRV-03', 'agent-003': 'WS-022' };

function writeSettings(o: { findings?: boolean; orgs?: Record<string, unknown> } = {}) {
  const notices = {
    enabled: true, recipients: RECIPIENTS, lead_minutes: 5, max_wait_minutes: 60, pickup_window_minutes: 120,
    send_finished: true, last_smtp_check_at: NOW.toISOString(), last_smtp_check_ok: true, last_smtp_check_message: 'ok',
    ...(o.findings === undefined ? {} : { finished_include_findings: o.findings }),
  };
  fs.mkdirSync(SETTINGS_DIR, { recursive: true });
  fs.writeFileSync(path.join(SETTINGS_DIR, 'integrations.json'), JSON.stringify({
    alerts: {
      thresholds: { enabled: false },
      cooldown_minutes: 15,
      email: {
        smtp_host: 'smtp.example.test', smtp_port: 587, smtp_secure: false, smtp_user: 'user', smtp_pass: 'pass',
        from_address: 'pa@example.test', recipients: [], configured: true, enabled: true,
      },
    },
    pre_execution_notices: notices,
    ...(o.orgs ? { orgs: o.orgs } : {}),
  }));
}

/** A sent run notice whose pickup deadline passed a minute before `NOW`. */
function insertSentNotice(id: string, orgId: string = ORG) {
  const deadline = NOW.getTime() - MIN;
  testDb.prepare(`
    INSERT INTO run_notices (id, kind, state, source_type, schedule_ids, timezone, announced_agent_ids, created_by,
      created_at, recipients, sent_at, release_at, pickup_deadline, window_end, finished_attempts, org_id)
    VALUES (?, 'run', 'sent', 'run_now', '[]', 'UTC', '[]', 'alice', ?, ?, ?, ?, ?, ?, 0, ?)
  `).run(
    id,
    new Date(deadline - 200 * MIN).toISOString(),
    JSON.stringify(RECIPIENTS),
    new Date(deadline - 195 * MIN).toISOString(),
    new Date(deadline - 190 * MIN).toISOString(),
    new Date(deadline).toISOString(),
    new Date(deadline + 5 * MIN).toISOString(),
    orgId,
  );
}

interface TaskSpec {
  id: string;
  agentId?: string;
  orgId?: string;
  uuid?: string;
  category?: string;
  techniques?: string[];
  status?: string;
  /** exit_code of the default result */
  exit?: number;
  /** A whole result, replacing the default; null for none. */
  result?: Record<string, unknown> | null;
  createdAt: string;
  completedAt?: string | null;
  assignedAt?: string | null;
  noticeId?: string | null;
}

function addTask(s: TaskSpec) {
  const agentId = s.agentId ?? 'agent-001';
  const uuid = s.uuid ?? RANSOM;
  insertTestTask(testDb, {
    id: s.id,
    agent_id: agentId,
    org_id: s.orgId ?? ORG,
    created_at: s.createdAt,
    ttl: 315360000,
    payload: JSON.stringify({
      test_uuid: uuid,
      test_name: NAMES[uuid],
      binary_name: `${uuid}.exe`,
      execution_timeout: 300,
      metadata: { category: s.category ?? 'intel-driven', techniques: s.techniques ?? ['T1486'] },
    }),
  });
  const result = s.result === null
    ? null
    : JSON.stringify(s.result ?? { exit_code: s.exit ?? 101, hostname: HOSTS[agentId], stdout: '', stderr: '' });
  testDb
    .prepare('UPDATE tasks SET status = ?, result = ?, completed_at = ?, assigned_at = ?, notice_id = ? WHERE id = ?')
    .run(
      s.status ?? 'completed',
      result,
      s.completedAt === undefined ? s.createdAt : s.completedAt,
      s.assignedAt ?? null,
      s.noticeId ?? null,
      s.id,
    );
}

/** A task of the notice's run. */
const run = (s: Omit<TaskSpec, 'createdAt'> & { createdAt?: string }, noticeId = 'n1') =>
  addTask({ createdAt: RUN_CREATED, completedAt: RUN_DONE, assignedAt: RUN_ASSIGNED, noticeId, ...s });

/** An earlier task of the same test on the same host, outside the notice. */
const earlier = (s: TaskSpec) => addTask({ noticeId: null, ...s });

function archive(s: { id: string; createdAt: string; exit: number; agentId?: string; uuid?: string }) {
  const agentId = s.agentId ?? 'agent-001';
  const uuid = s.uuid ?? RANSOM;
  const row = {
    id: s.id, agent_id: agentId, org_id: ORG, type: 'execute_test', status: 'completed',
    payload: JSON.stringify({ test_uuid: uuid, test_name: NAMES[uuid], metadata: { category: 'intel-driven', techniques: ['T1486'] } }),
    result: JSON.stringify({ exit_code: s.exit, hostname: HOSTS[agentId], stdout: '' }),
    created_at: s.createdAt, completed_at: s.createdAt, notice_id: null,
  };
  testDb
    .prepare('INSERT INTO deleted_tasks (id, agent_id, org_id, type, status, row, deleted_at, deleted_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(s.id, agentId, ORG, 'execute_test', 'completed', JSON.stringify(row), '2026-12-08T00:00:00.000Z', 'alice');
}

const notice = (id: string) =>
  testDb.prepare('SELECT finished_attempts, finished_sent_at FROM run_notices WHERE id = ?').get(id) as {
    finished_attempts: number;
    finished_sent_at: string | null;
  };

function finishedMails() {
  return mockSendMail.mock.calls
    .map((c) => c[1] as { subject: string; html: string })
    .filter((m) => m.subject.includes('finished'));
}

function cell(html: string, label: string): number {
  const m = new RegExp(`>(\\d+)</div><div[^>]*>${label}</div>`).exec(html);
  if (!m) throw new Error(`no ${label} cell`);
  return Number(m[1]);
}

const COUNT_LABELS = ['Protected', 'Prevented', 'Detected', 'Unprotected', 'Error', 'Not run'];
const counts = (html: string) => COUNT_LABELS.map((l) => cell(html, l));

const COMPARISON_LINE = 'The comparison with earlier results could not be made.';
const UNAVAILABLE_LINE = 'EDR results were unavailable, so these counts use test exit codes only.';

/** The plain email `sendFinished` draws for one run of the RANSOM test on WS-014 that ran unblocked. */
function countsOnlyEmail(extra: { comparisonUnavailable?: boolean } = {}) {
  return buildFinishedEmail({
    runTag: runTag('n1'),
    timezone: 'UTC',
    startedAt: new Date('2026-12-08T09:05:00.000Z'),
    finishedAt: new Date('2026-12-08T09:30:00.000Z'),
    counts: { protected: 0, prevented: 0, detected: 0, unprotected: 1, error: 0, notRun: 0 },
    edrUnavailable: false,
    edrTerminated: undefined,
    uiUrl: tasksUiUrl(),
    ...extra,
  });
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  testDb = createTestDatabase();
  for (const [id, hostname] of Object.entries(HOSTS)) insertTestAgent(testDb, { id, org_id: ORG, hostname });
  fs.rmSync(SETTINGS_DIR, { recursive: true, force: true });
  writeSettings();
  mockSendMail.mockImplementation(async (_cfg: unknown, mail: { to: string[] }) => ({ accepted: mail.to, rejected: [] }));
  mockFetchEdrDocs.mockImplementation(async () => ({ status: 'not_configured', docs: new Map() }));
  mockReadAdvice.mockImplementation(() => null);
  mockGetAcceptances.mockImplementation(async () => ({}));
  esConfigured.value = false;
  edrOn.value = false;
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  vi.useRealTimers();
});

afterAll(() => {
  fs.rmSync(path.dirname(SETTINGS_DIR), { recursive: true, force: true });
});

describe('Finished email with findings', () => {
  it('with the switch off the email body equals the pinned counts-only email and no earlier result is read', async () => {
    writeSettings({ findings: false });
    insertSentNotice('n1');
    earlier({ id: 'e1', createdAt: '2026-12-07 09:00:00', exit: 126 });
    run({ id: 'r1' });

    expect((await processNotices(NOW)).finished).toBe(1);
    const mail = finishedMails()[0];
    const expected = countsOnlyEmail();
    expect(mail.subject).toBe(expected.subject);
    expect(mail.html).toBe(expected.html);
    expect(listEarlierResults).not.toHaveBeenCalled();
    expect(mockCreateAdviceReader).not.toHaveBeenCalled();
    expect(mockFetchEdrDocs).toHaveBeenCalledTimes(1);
    expect(mockFetchEdrDocs).toHaveBeenCalledWith(['r1']);
  });

  it('reports a pair that was protected yesterday and is unprotected now under Act first, with advice', async () => {
    insertSentNotice('n1');
    earlier({ id: 'e1', createdAt: '2026-12-07 09:00:00', exit: 126 });
    run({ id: 'r1' });
    mockReadAdvice.mockImplementation(() => ({ techniqueId: 'T1486', excerpt: 'Turn on <b>controlled folder access</b>.' }));

    expect((await processNotices(NOW)).finished).toBe(1);
    const mail = finishedMails()[0];
    expect(mail.subject).toBe(`[ProjectAchilles] Security testing finished — ${runTag('n1')} — 1 newly unprotected`);
    expect(mail.html).toContain('Act first · newly unprotected (1)');
    expect(mail.html).toMatch(/Was <strong[^>]*>Protected<\/strong> on Dec 7\./);
    expect(mail.html).toContain('Turn on &lt;b&gt;controlled folder access&lt;/b&gt;.');
    expect(mail.html).toContain(`href="${consoleUrl(`/tests/${RANSOM}`)}"`);
    expect(mail.html).toContain(`href="${consoleUrl('/analytics/report?date=30d')}"`);
    expect(mail.html).toContain(`href="${tasksUiUrl()}"`);
    expect(mail.html).not.toContain(COMPARISON_LINE);
    expect(mockReadAdvice).toHaveBeenCalledWith(RANSOM, ['T1486']);
    expect(cell(mail.html, 'Unprotected')).toBe(1);
  });

  it('reports still unprotected with the date of the first unprotected result in the streak', async () => {
    insertSentNotice('n1');
    // Ransomware chain on WS-014: protected Dec 1, then unprotected from Dec 3 (an error on Dec 5 in between).
    earlier({ id: 'e1', createdAt: '2026-12-01 09:00:00', exit: 126 });
    earlier({ id: 'e3', createdAt: '2026-12-03 09:00:00', exit: 101 });
    earlier({ id: 'e5', createdAt: '2026-12-05 09:00:00', exit: 999 });
    earlier({ id: 'e6', createdAt: '2026-12-06 09:00:00', exit: 101 });
    earlier({ id: 'e7', createdAt: '2026-12-07 09:00:00', exit: 101 });
    run({ id: 'r1' });
    // Credential dump on SRV-03: unprotected every day for longer than the look-back.
    for (let i = 0; i < 35; i++) {
      const day = new Date(Date.UTC(2026, 11, 7) - i * 86_400_000).toISOString().slice(0, 10);
      earlier({ id: `c${i}`, agentId: 'agent-002', uuid: CRED, createdAt: `${day} 09:00:00`, exit: 101 });
    }
    run({ id: 'r2', agentId: 'agent-002', uuid: CRED });

    expect((await processNotices(NOW)).finished).toBe(1);
    const html = finishedMails()[0].html;
    expect(html).toContain('Still unprotected (2)');
    expect(html).not.toContain('Act first');
    expect(html).toContain('since Dec 3<br>');
    // The 30th earlier task is Nov 8; the walk stops there.
    expect(html).toContain('since at least Nov 8<br>');
  });

  it('walks back past an errored run to find the previous verdict', async () => {
    insertSentNotice('n1');
    earlier({ id: 'e5', createdAt: '2026-12-05 09:00:00', exit: 126 });
    earlier({ id: 'e6', createdAt: '2026-12-06 09:00:00', exit: 999 });
    earlier({ id: 'e7', createdAt: '2026-12-07 09:00:00', status: 'failed', result: { error: 'Agent went offline during execution', exit_code: -1 } });
    run({ id: 'r1' });

    await processNotices(NOW);
    const html = finishedMails()[0].html;
    expect(html).toContain('Act first · newly unprotected (1)');
    expect(html).toMatch(/Was <strong[^>]*>Protected<\/strong> on Dec 5\./);
    expect(listEarlierResults.mock.calls.map((c) => [c[3], c[4]])).toEqual([[1, 0], [1, 1], [1, 2]]);
  });

  it('reports fixed when the previous result was unprotected and this one is prevented', async () => {
    insertSentNotice('n1');
    earlier({ id: 'e7', createdAt: '2026-12-07 09:00:00', exit: 101 });
    run({ id: 'r1', exit: 999 });
    mockFetchEdrDocs.mockImplementation(async () => ({
      status: 'ok',
      docs: new Map<string, Record<string, unknown>>([
        ['r1', { event: { ERROR: 999 }, f0rtika: { defender_prevented: true, defender_prevention_action: 'process_killed' } }],
      ]),
    }));

    await processNotices(NOW);
    const html = finishedMails()[0].html;
    expect(html).toContain('Fixed since the previous run (1)');
    expect(html).toContain('now Prevented');
    expect(html).toContain('Defender: prevented (process killed)');
    expect(cell(html, 'Prevented')).toBe(1);
    // The run and the previous result were judged on one answer.
    expect(mockFetchEdrDocs).toHaveBeenCalledTimes(1);
    expect(mockFetchEdrDocs).toHaveBeenCalledWith(['r1', 'e7']);
  });

  describe('a previous result that a person confirmed as stopped by a control', () => {
    const CONFIRMED_STOPPED = {
      event: { ERROR: 999 },
      f0rtika: { confirmed_detected: true, confirmed_stage_detected: true, confirmed_prevented: true, confirmed_stage_prevented: true, confirmed_override_id: 7 },
    };
    const arrange = () => {
      insertSentNotice('n1');
      earlier({ id: 'e7', createdAt: '2026-12-07 09:00:00', exit: 999 });
      run({ id: 'r1' });
      mockFetchEdrDocs.mockImplementation(async () => ({
        status: 'ok',
        docs: new Map<string, Record<string, unknown>>([['e7', CONFIRMED_STOPPED]]),
      }));
    };
    afterEach(() => { confirming.on = false; });

    it('is named as Prevented, and as confirmed by a person, on a server that counts confirmations', async () => {
      confirming.on = true;
      arrange();
      await processNotices(NOW);
      const html = finishedMails()[0].html;
      expect(html).toContain('Act first · newly unprotected (1)');
      expect(html).toMatch(/Was <strong[^>]*>Prevented<\/strong> on Dec 7 \(confirmed by a person\)\./);
    });

    it('is no result to compare with in this release, and the email says nothing of a confirmation', async () => {
      arrange();
      await processNotices(NOW);
      const html = finishedMails()[0].html;
      expect(html).toContain('First result (1)');
      expect(html).not.toContain('newly unprotected (1)');
      expect(html).not.toContain('confirmed by a person');
    });
  });

  it('uses a previous result that lives only in deleted_tasks', async () => {
    insertSentNotice('n1');
    archive({ id: 'd7', createdAt: '2026-12-07 09:00:00', exit: 126 });
    run({ id: 'r1' });

    await processNotices(NOW);
    const html = finishedMails()[0].html;
    expect(html).toContain('Act first · newly unprotected (1)');
    expect(html).toMatch(/Was <strong[^>]*>Protected<\/strong> on Dec 7\./);
  });

  it('leaves an accepted pair out of Act first and counts it', async () => {
    esConfigured.value = true;
    mockFetchEdrDocs.mockImplementation(async () => ({ status: 'ok', docs: new Map() }));
    insertSentNotice('n1');
    // Single-binary: accepted globally.
    earlier({ id: 'e1', createdAt: '2026-12-07 09:00:00', exit: 126 });
    run({ id: 'r1' });
    // Multi-stage, both unprotected stages covered: one on this host with its control id, one globally by name.
    const stages = (exits: [number, number]) => ({
      exit_code: 101,
      hostname: 'SRV-03',
      bundle_results: {
        bundle_id: LATERAL,
        controls: [
          { control_id: 'S1', control_name: 'Stage one', exit_code: exits[0], techniques: ['T1021'] },
          { control_id: 'S2', control_name: 'Stage two', exit_code: exits[1], techniques: ['T1570'] },
        ],
      },
    });
    earlier({ id: 'e2', agentId: 'agent-002', uuid: LATERAL, createdAt: '2026-12-07 09:00:00', result: stages([126, 101]) });
    run({ id: 'r2', agentId: 'agent-002', uuid: LATERAL, result: stages([101, 101]) });
    // The same test on another host: only Stage two is covered there, so it is not accepted.
    earlier({ id: 'e3', agentId: 'agent-003', uuid: LATERAL, createdAt: '2026-12-07 09:00:00', result: { ...stages([126, 101]), hostname: 'WS-022' } });
    run({ id: 'r3', agentId: 'agent-003', uuid: LATERAL, result: { ...stages([101, 101]), hostname: 'WS-022' } });

    const acc = (o: Partial<RiskAcceptance>): RiskAcceptance => ({
      acceptance_id: 'a', test_name: 'x', justification: 'j', accepted_by: 'u', accepted_by_name: 'U',
      accepted_at: '2026-12-01T00:00:00.000Z', status: 'active', ...o,
    });
    mockGetAcceptances.mockImplementation(async () => ({
      'Ransomware chain': [acc({ test_name: 'Ransomware chain', scope: 'global' })],
      'Stage one::S1': [acc({ test_name: 'Stage one', control_id: 'S1', scope: 'host', hostname: 'SRV-03' })],
      'Stage two': [acc({ test_name: 'Stage two', scope: 'global' })],
    }));

    await processNotices(NOW);
    const html = finishedMails()[0].html;
    expect(mockGetAcceptances).toHaveBeenCalledTimes(1);
    const [names, org, options] = mockGetAcceptances.mock.calls[0];
    expect([...names].sort()).toEqual(['Lateral chain', 'Ransomware chain', 'Stage one', 'Stage two']);
    expect(org).toBe(ORG);
    // The email never creates the acceptances index.
    expect(options).toEqual({ createIndex: false });
    expect(html).toContain('2 unprotected results are covered by a risk acceptance.');
    expect(html).toContain('Act first · newly unprotected (1)');
    expect(html).toContain('Lateral chain <span style="font-weight:400;color:#52525b;">on</span> 1 host: WS-022');
    expect(html).not.toContain('Ransomware chain <span');
    expect(cell(html, 'Unprotected')).toBe(3);
  });

  it('judges both sides on exit codes when Elasticsearch is unavailable', async () => {
    esConfigured.value = true;
    mockFetchEdrDocs.mockImplementation(async () => ({ status: 'unavailable', docs: new Map() }));
    insertSentNotice('n1');
    earlier({ id: 'e6', createdAt: '2026-12-06 09:00:00', exit: 126 });
    // An error on exit codes, whatever its EDR doc would say.
    earlier({ id: 'e7', createdAt: '2026-12-07 09:00:00', exit: 999 });
    run({ id: 'r1' });

    await processNotices(NOW);
    const html = finishedMails()[0].html;
    expect(mockFetchEdrDocs).toHaveBeenCalledTimes(1);
    expect(mockFetchEdrDocs).toHaveBeenCalledWith(['r1', 'e7']);
    expect(html).toContain(UNAVAILABLE_LINE);
    expect(html).toMatch(/Was <strong[^>]*>Protected<\/strong> on Dec 6\./);
    expect(html).not.toContain(COMPARISON_LINE);
    // No further Elasticsearch call: nothing is treated as accepted.
    expect(mockGetAcceptances).not.toHaveBeenCalled();
  });

  it('sends the counts-only email with the comparison line when building findings throws, and marks the notice finished', async () => {
    insertSentNotice('n1');
    earlier({ id: 'e1', createdAt: '2026-12-07 09:00:00', exit: 126 });
    run({ id: 'r1' });
    listEarlierResults.mockImplementationOnce(() => {
      throw new Error('disk I/O error');
    });

    expect((await processNotices(NOW)).finished).toBe(1);
    const mail = finishedMails()[0];
    const expected = countsOnlyEmail({ comparisonUnavailable: true });
    expect(mail.subject).toBe(expected.subject);
    expect(mail.html).toBe(expected.html);
    expect(mail.html).toContain(COMPARISON_LINE);
    expect(notice('n1')).toEqual({ finished_attempts: 0, finished_sent_at: NOW.toISOString() });
    expect(warn).toHaveBeenCalledWith(`[Notices] Findings for ${runTag('n1')} could not be built: disk I/O error`);
  });

  it('falls back the same way when a later Elasticsearch lookup does not answer ok', async () => {
    insertSentNotice('n1');
    earlier({ id: 'e6', createdAt: '2026-12-06 09:00:00', exit: 126 });
    earlier({ id: 'e7', createdAt: '2026-12-07 09:00:00', exit: 999 });
    run({ id: 'r1' });
    mockFetchEdrDocs
      .mockImplementationOnce(async () => ({ status: 'ok', docs: new Map() }))
      .mockImplementationOnce(async () => ({ status: 'unavailable', docs: new Map() }));

    expect((await processNotices(NOW)).finished).toBe(1);
    expect(mockFetchEdrDocs.mock.calls.map((c) => c[0])).toEqual([['r1', 'e7'], ['e6']]);
    // The counts keep the first answer, which was ok.
    expect(finishedMails()[0].html).toBe(countsOnlyEmail({ comparisonUnavailable: true }).html);
    expect(notice('n1')).toEqual({ finished_attempts: 0, finished_sent_at: NOW.toISOString() });
  });

  it('compares a run with no documents of its own when Elasticsearch is not configured', async () => {
    // As the real lookup: no ids, no call, "ok".
    mockFetchEdrDocs.mockImplementation(async (ids: string[]) => ({ status: ids.length === 0 ? 'ok' : 'not_configured', docs: new Map() }));
    insertSentNotice('n1');
    earlier({ id: 'e6', createdAt: '2026-12-06 09:00:00', exit: 101 });
    earlier({ id: 'e7', createdAt: '2026-12-07 09:00:00', status: 'failed', result: { error: 'Agent went offline during execution', exit_code: -1 } });
    run({
      id: 'r1', status: 'failed',
      result: {
        error: 'Agent went offline during execution', exit_code: -1, hostname: 'WS-014',
        edr_terminated: { vendors: ['sentinelone'], alert_ids: ['s1-1'], killed_at: '2026-12-08T09:20:00.000Z', reconciled_at: '2026-12-08T09:25:00.000Z' },
      },
    });

    await processNotices(NOW);
    const html = finishedMails()[0].html;
    expect(mockFetchEdrDocs.mock.calls.map((c) => c[0])).toEqual([[], ['e6']]);
    expect(html).not.toContain(COMPARISON_LINE);
    expect(html).toContain('Fixed since the previous run (1)');
  });

  it('falls back when the run has no documents of its own and a later lookup is unavailable, never saying Fixed', async () => {
    // As the real lookup: no ids, no call, "ok"; Elasticsearch is down for the rest.
    mockFetchEdrDocs.mockImplementation(async (ids: string[]) => ({ status: ids.length === 0 ? 'ok' : 'unavailable', docs: new Map() }));
    insertSentNotice('n1');
    earlier({ id: 'e5', createdAt: '2026-12-05 09:00:00', exit: 101 });
    // Defender prevented this one, but only its Elasticsearch document says so.
    earlier({ id: 'e6', createdAt: '2026-12-06 09:00:00', exit: 999 });
    earlier({ id: 'e7', createdAt: '2026-12-07 09:00:00', status: 'failed', result: { error: 'Agent went offline during execution', exit_code: -1 } });
    run({
      id: 'r1', status: 'failed',
      result: {
        error: 'Agent went offline during execution', exit_code: -1, hostname: 'WS-014',
        edr_terminated: { vendors: ['sentinelone'], alert_ids: ['s1-1'], killed_at: '2026-12-08T09:20:00.000Z', reconciled_at: '2026-12-08T09:25:00.000Z' },
      },
    });

    expect((await processNotices(NOW)).finished).toBe(1);
    const html = finishedMails()[0].html;
    expect(mockFetchEdrDocs.mock.calls.map((c) => c[0])).toEqual([[], ['e6']]);
    expect(html).toContain(COMPARISON_LINE);
    expect(html).not.toContain('Fixed since the previous run');
    expect(cell(html, 'Protected')).toBe(1);
    expect(notice('n1')).toEqual({ finished_attempts: 0, finished_sent_at: NOW.toISOString() });
  });

  it('falls back the same way when drawing the findings throws', async () => {
    insertSentNotice('n1');
    // A stored time nothing can read: the drawing of "Was Protected on …" throws.
    earlier({ id: 'e1', createdAt: '0000-00-00 00:00:00', completedAt: 'garbage', exit: 126 });
    run({ id: 'r1' });

    expect((await processNotices(NOW)).finished).toBe(1);
    expect(finishedMails()[0].html).toBe(countsOnlyEmail({ comparisonUnavailable: true }).html);
    expect(notice('n1')).toEqual({ finished_attempts: 0, finished_sent_at: NOW.toISOString() });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^\\[Notices\\] Findings for ${runTag('n1')} could not be built: `)));
  });

  it('does the same when the budget runs out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    insertSentNotice('n1');
    earlier({ id: 'e1', createdAt: '2026-12-07 09:00:00', exit: 126 });
    run({ id: 'r1' });
    // The first lookup never answers; the counts then ask again for the run alone.
    mockFetchEdrDocs.mockImplementationOnce(() => new Promise<EdrAnswer>(() => {}));

    const pass = processNotices(NOW);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(finishedMails()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pass).finished).toBe(1);
    expect(finishedMails()[0].html).toBe(countsOnlyEmail({ comparisonUnavailable: true }).html);
    expect(mockFetchEdrDocs).toHaveBeenCalledTimes(2);
    expect(mockFetchEdrDocs.mock.calls[1][0]).toEqual(['r1']);
    expect(notice('n1')).toEqual({ finished_attempts: 0, finished_sent_at: NOW.toISOString() });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^\\[Notices\\] Findings for ${runTag('n1')} could not be built: `)));
  });

  it('stops the abandoned work at its next check once the budget has fired', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
    insertSentNotice('n1');
    earlier({ id: 'e6', createdAt: '2026-12-06 09:00:00', exit: 126 });
    // Not conclusive: without the stop the work would read one further back and ask Elasticsearch again.
    earlier({ id: 'e7', createdAt: '2026-12-07 09:00:00', exit: 999 });
    run({ id: 'r1' });
    let answer!: (a: EdrAnswer) => void;
    mockFetchEdrDocs.mockImplementationOnce(() => new Promise<EdrAnswer>((resolve) => { answer = resolve; }));

    const pass = processNotices(NOW);
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await pass).finished).toBe(1);
    expect(finishedMails()[0].html).toBe(countsOnlyEmail({ comparisonUnavailable: true }).html);
    expect(listEarlierResults).toHaveBeenCalledTimes(1);
    expect(mockFetchEdrDocs).toHaveBeenCalledTimes(2);

    // The first lookup answers after the email went: the work must not go on.
    answer({ status: 'ok', docs: new Map() });
    for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(listEarlierResults).toHaveBeenCalledTimes(1);
    expect(mockFetchEdrDocs).toHaveBeenCalledTimes(2);
  });

  it('keeps the six counts identical to the switch-off email for the same run', async () => {
    insertSentNotice('n1');
    const killed = {
      error: 'Agent went offline during execution', exit_code: -1,
      edr_terminated: { vendors: ['sentinelone'], alert_ids: ['s1-1'], killed_at: '2026-12-08T09:20:00.000Z', reconciled_at: '2026-12-08T09:25:00.000Z' },
    };
    run({ id: 't-p', exit: 126 });
    run({ id: 't-pv', agentId: 'agent-002', exit: 999 });
    run({ id: 't-d', agentId: 'agent-003', exit: 101 });
    run({ id: 't-u', uuid: CRED, exit: 101 });
    run({ id: 't-e', uuid: CRED, agentId: 'agent-002', exit: 1 });
    run({ id: 't-n', uuid: CRED, agentId: 'agent-003', status: 'expired', result: null });
    run({ id: 't-k', uuid: LATERAL, status: 'failed', result: killed });
    earlier({ id: 'e-u', uuid: CRED, createdAt: '2026-12-07 09:00:00', exit: 126 });
    earlier({ id: 'e-d', agentId: 'agent-003', createdAt: '2026-12-07 09:00:00', exit: 101 });
    const docs = new Map<string, Record<string, unknown>>([
      ['t-pv', { event: { ERROR: 999 }, f0rtika: { defender_prevented: true, defender_prevention_action: 'process_killed' } }],
      ['t-d', { event: { ERROR: 101 }, f0rtika: { defender_detected: true } }],
    ]);
    mockFetchEdrDocs.mockImplementation(async (ids: string[]) => ({
      status: 'ok',
      docs: new Map([...docs].filter(([id]) => ids.includes(id))),
    }));

    writeSettings({ findings: false });
    await processNotices(NOW);
    const off = finishedMails()[0];

    testDb.prepare('UPDATE run_notices SET finished_sent_at = NULL').run();
    writeSettings({ findings: true });
    await processNotices(NOW);
    const on = finishedMails()[1];

    expect(counts(off.html)).toEqual([2, 1, 1, 1, 1, 1]);
    expect(counts(on.html)).toEqual(counts(off.html));
    const killedLine = 'Stopped by SentinelOne: the EDR terminated the agent and the test. Stages not reported. 1 run counted as Protected.';
    expect(off.html).toContain(killedLine);
    expect(on.html).toContain(killedLine);
    expect(on.html).toContain('Act first · newly unprotected (1)');
    expect(on.html).toContain('Fixed since the previous run (1)');
  });

  it('waits while a result is younger than 10 minutes with an EDR connected, then sends', async () => {
    edrOn.value = true;
    insertSentNotice('n1');
    run({ id: 'r1', completedAt: '2026-12-08 11:55:00' });

    expect((await processNotices(NOW)).finished).toBe(0);
    expect(finishedMails()).toHaveLength(0);
    expect(notice('n1')).toEqual({ finished_attempts: 0, finished_sent_at: null });

    expect((await processNotices(new Date(NOW.getTime() + 4 * MIN))).finished).toBe(0);
    expect((await processNotices(new Date(NOW.getTime() + 5 * MIN))).finished).toBe(1);
    expect(finishedMails()).toHaveLength(1);
  });

  it('does not wait with findings off', async () => {
    edrOn.value = true;
    writeSettings({ findings: false });
    insertSentNotice('n1');
    run({ id: 'r1', completedAt: '2026-12-08 11:55:00' });

    expect((await processNotices(NOW)).finished).toBe(1);
  });

  it('builds at most 5 emails with findings in one pass and sends the rest on the next', async () => {
    writeSettings({
      orgs: {
        'org-002': {
          pre_execution_notices: {
            enabled: true, recipients: RECIPIENTS, lead_minutes: 5, max_wait_minutes: 60, pickup_window_minutes: 120,
            send_finished: true, finished_include_findings: false,
          },
        },
      },
    });
    for (let i = 1; i <= 6; i++) {
      insertSentNotice(`n${i}`);
      run({ id: `r${i}` }, `n${i}`);
    }
    insertSentNotice('n-off', 'org-002');
    run({ id: 'r-off', orgId: 'org-002' }, 'n-off');

    expect((await processNotices(NOW)).finished).toBe(6);
    expect(mockCreateAdviceReader).toHaveBeenCalledTimes(5);
    expect(notice('n-off').finished_sent_at).toBe(NOW.toISOString());
    const waiting = testDb.prepare('SELECT id, finished_attempts FROM run_notices WHERE finished_sent_at IS NULL').all();
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ finished_attempts: 0 });

    const next = new Date(NOW.getTime() + MIN);
    expect((await processNotices(next)).finished).toBe(1);
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM run_notices WHERE finished_sent_at IS NULL').get()).toEqual({ n: 0 });
    // The sixth email, sent on the next pass, carries findings, not the comparison line.
    const sixth = finishedMails().at(-1)!.html;
    expect(sixth).toContain('First result (1)');
    expect(sixth).not.toContain(COMPARISON_LINE);
  });

  it('gives the event loop a turn once about 50 ms of work have passed, also in a small run', async () => {
    insertSentNotice('n1');
    earlier({ id: 'e1', createdAt: '2026-12-07 09:00:00', exit: 126 });
    earlier({ id: 'e2', agentId: 'agent-002', createdAt: '2026-12-07 09:00:00', exit: 126 });
    run({ id: 'r1' });
    run({ id: 'r2', agentId: 'agent-002' });
    const real = listEarlierResults.getMockImplementation()!;
    let turned = false;
    let turnedBeforeSecond: boolean | null = null;
    listEarlierResults
      .mockImplementationOnce((...args) => {
        setImmediate(() => { turned = true; });
        const until = Date.now() + 60;
        while (Date.now() < until) { /* a slow read */ }
        return real(...args);
      })
      .mockImplementationOnce((...args) => {
        turnedBeforeSecond = turned;
        return real(...args);
      });

    await processNotices(NOW);
    expect(turnedBeforeSecond).toBe(true);
    expect(finishedMails()[0].html).toContain('Act first · newly unprotected (2)');
  });

  it('says all N stages ran only for a multi-stage test whose every stage ran unprotected', async () => {
    insertSentNotice('n1');
    const stages = (exits: number[]) => ({
      exit_code: 101, hostname: 'WS-014',
      bundle_results: { bundle_id: 'b', controls: exits.map((exit_code, i) => ({ control_id: `S${i + 1}`, control_name: `Stage ${i + 1}`, exit_code, techniques: ['T1021'] })) },
    });
    earlier({ id: 'e1', createdAt: '2026-12-07 09:00:00', exit: 126 });
    run({ id: 'r1', result: stages([101, 101, 101]) });
    // A stage that ended in a test error: the run is unprotected, but not every stage ran unstopped.
    earlier({ id: 'e2', uuid: CRED, createdAt: '2026-12-07 09:00:00', exit: 126 });
    run({ id: 'r2', uuid: CRED, result: stages([101, 999, 101]) });

    await processNotices(NOW);
    const html = finishedMails()[0].html;
    expect(html).toContain('Act first · newly unprotected (2)');
    const card = (name: string) => html.split('border-left:4px solid #b91c1c;').find((c) => c.includes(`>${name} <span`))!;
    expect(card('Ransomware chain')).toContain('All 3 stages ran, none was stopped.');
    expect(card('Credential dump')).not.toContain('stages ran');
  });

  it('draws a not-run reason without repeating "Not run" under the Not run label', async () => {
    insertSentNotice('n1');
    run({ id: 'r1', status: 'expired', result: { error: 'Not run: host offline during notice window', exit_code: -1, stdout: '', stderr: '', execution_duration_ms: 0 } });
    run({ id: 'r2', uuid: CRED, status: 'expired', result: { error: 'Not run: notice not delivered', exit_code: -1, stdout: '', stderr: '', execution_duration_ms: 0 } });

    await processNotices(NOW);
    const html = finishedMails()[0].html;
    expect(html).toContain('Ransomware chain on 1 host: WS-014: Host offline during notice window.');
    expect(html).toContain('Credential dump on 1 host: WS-014: Notice not delivered.');
    expect(html).not.toMatch(/: Not run:/i);
  });

  it('strips a leading "Not run:" from a reason only when the pair did not run', () => {
    expect(reasonOf('notRun', null, { error: 'Not run: host offline during notice window' } as TaskResult)).toBe('Host offline during notice window');
    expect(reasonOf('notRun', null, { error: 'not run:   notice not delivered' } as TaskResult)).toBe('Notice not delivered');
    expect(reasonOf('error', null, { error: 'Not run: host offline during notice window' } as TaskResult)).toBe('Not run: host offline during notice window');
  });

  it('collapses the whitespace of a failed task reason and caps it at 160 characters', async () => {
    insertSentNotice('n1');
    const error = `Agent went offline\n\n   during   execution ${'x'.repeat(300)}`;
    run({ id: 'r1', status: 'failed', result: { error, exit_code: -1, hostname: 'WS-014' } });

    await processNotices(NOW);
    const html = finishedMails()[0].html;
    const reason = /Not run\.<\/strong> Ransomware chain on 1 host: WS-014: ([^<]*)<\/td>/.exec(html)?.[1];
    expect(reason).toBeDefined();
    expect(reason!.startsWith('Agent went offline during execution xxx')).toBe(true);
    expect(reason!.endsWith('…')).toBe(true);
    expect([...reason!]).toHaveLength(160);
  });

  it('scopes earlier results to the notice organization', async () => {
    insertSentNotice('n1');
    // The same test on the same agent, recorded under another organization.
    earlier({ id: 'e-other', orgId: 'org-002', createdAt: '2026-12-07 09:00:00', exit: 126 });
    run({ id: 'r1' });

    await processNotices(NOW);
    const html = finishedMails()[0].html;
    expect(html).not.toContain('Act first');
    expect(html).toContain('First result (1)');
    expect(listEarlierResults).toHaveBeenCalledWith({ testUuid: RANSOM, agentId: 'agent-001', orgId: ORG }, 'n1', RUN_CREATED, 1, 0);
  });

  it('names a host by the result hostname, then the agents table, then the agent id, when the agent row is gone', async () => {
    insertSentNotice('n1');
    insertTestAgent(testDb, { id: 'agent-004', org_id: ORG, hostname: 'stale-name' });
    insertTestAgent(testDb, { id: 'agent-gone', org_id: ORG, hostname: 'removed-name' });
    // The result's own hostname wins over the agents table.
    run({ id: 'r1', agentId: 'agent-004', result: { exit_code: 101, hostname: 'WS-031' } });
    // No hostname in the result: the agents table.
    run({ id: 'r2', uuid: CRED, agentId: 'agent-002', result: { exit_code: 101 } });
    // Neither: the agent id.
    run({ id: 'r3', uuid: LATERAL, agentId: 'agent-gone', result: { exit_code: 101 } });
    testDb.pragma('foreign_keys = OFF');
    testDb.prepare('DELETE FROM agents WHERE id = ?').run('agent-gone');

    await processNotices(NOW);
    const html = finishedMails()[0].html;
    expect(html).toContain('First result (3)');
    expect(html).toContain('1 host: WS-031');
    expect(html).toContain('1 host: SRV-03');
    expect(html).toContain('1 host: agent-gone');
    expect(html).not.toContain('stale-name');
    expect(html).not.toContain('removed-name');
  });
});
