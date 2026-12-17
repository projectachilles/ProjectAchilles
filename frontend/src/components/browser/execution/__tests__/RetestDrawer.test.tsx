import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { TestMetadata } from '@/types/test';
import type { AgentSummary } from '@/types/agent';
import type { RetestPlan } from '@/services/api/analytics';

const api = vi.hoisted(() => ({
  listAgents: vi.fn(),
  createTasks: vi.fn(),
  createTasksBatch: vi.fn(),
  createSchedule: vi.fn(),
  getTestRecency: vi.fn(),
  getBuildInfo: vi.fn(),
  getAllTests: vi.fn(),
  listIndices: vi.fn(),
  getAzureSettings: vi.fn(),
}));

vi.mock('@/services/api/agent', () => ({
  agentApi: {
    listAgents: api.listAgents,
    createTasks: api.createTasks,
    createTasksBatch: api.createTasksBatch,
    createSchedule: api.createSchedule,
    getTestRecency: api.getTestRecency,
  },
}));
vi.mock('@/services/api/browser', () => ({
  browserApi: { getBuildInfo: api.getBuildInfo, getAllTests: api.getAllTests },
}));
vi.mock('@/services/api/analytics', () => ({ analyticsApi: { listIndices: api.listIndices } }));
vi.mock('@/services/api/integrations', () => ({ integrationsApi: { getAzureSettings: api.getAzureSettings } }));

const caps = vi.hoisted(() => ({ preExecutionNotices: true, randomizedOnce: false, testRunRecency: true }));
vi.mock('@/hooks/useCapabilities', () => ({
  useCapabilities: () => ({
    preExecutionNotices: caps.preExecutionNotices,
    randomizedOnce: caps.randomizedOnce,
    testRunRecency: caps.testRunRecency,
  }),
}));

const { default: RetestDrawer } = await import('../RetestDrawer');

const libTest = (uuid: string, name: string): TestMetadata => ({
  uuid,
  name,
  techniques: [],
  isMultiStage: false,
  stages: [],
});

const agent = (id: string, hostname: string): AgentSummary => ({
  id,
  hostname,
  os: 'windows',
  arch: 'amd64',
  agent_version: '0.7.0',
  status: 'active',
  runtime_status: 'idle',
  last_heartbeat: null,
  tags: [],
  is_online: true,
} as unknown as AgentSummary);

const PLAN: RetestPlan = {
  tests: [
    { testUuid: 't1', testName: 'Test One', hostnames: ['host-1', 'host-2'] },
    { testUuid: 't2', testName: 'Test Two', hostnames: ['host-1'] },
  ],
  runs: 3,
};

const NO_RECENCY = { testUuids: [], runs: [], agents: [] };

beforeEach(() => {
  vi.clearAllMocks();
  caps.preExecutionNotices = true;
  caps.randomizedOnce = false;
  caps.testRunRecency = true;
  api.listAgents.mockResolvedValue({ agents: [agent('a1', 'host-1'), agent('a2', 'host-2')], total: 2 });
  api.getAllTests.mockResolvedValue([libTest('t1', 'Test One'), libTest('t2', 'Test Two')]);
  api.getBuildInfo.mockImplementation(async (uuid: string) => ({ exists: true, filename: `${uuid}.exe` }));
  api.getTestRecency.mockResolvedValue(NO_RECENCY);
  api.listIndices.mockResolvedValue([]);
  api.getAzureSettings.mockResolvedValue({ configured: false });
});

function renderPane(plan: RetestPlan = PLAN, props: { onClose?: () => void; onTasksCreated?: () => void } = {}) {
  return render(
    <MemoryRouter>
      <RetestDrawer open onClose={props.onClose ?? (() => {})} title="Not re-tested" plan={plan} onTasksCreated={props.onTasksCreated} />
    </MemoryRouter>,
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function enabledButton(name: string) {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
}

type SentRequest = { test_uuid: string; test_name: string; agent_ids: string[] };

describe('RetestDrawer', () => {
  it('shows each test with its own hosts and the run count', async () => {
    renderPane();

    await enabledButton('Execute (3)');
    expect(screen.getByText('2 test(s) · 3 run(s)')).toBeInTheDocument();
  });

  it('sends each test only its own hosts', async () => {
    api.createTasksBatch.mockResolvedValue([['k1', 'k2'], ['k3']]);
    // The plan's names differ from the library's: the library's name is sent.
    renderPane({
      tests: [
        { testUuid: 't1', testName: 'Old Name One', hostnames: ['host-1', 'host-2'] },
        { testUuid: 't2', testName: 'Old Name Two', hostnames: ['host-1'] },
      ],
      runs: 3,
    });

    await userEvent.click(await enabledButton('Execute (3)'));

    await waitFor(() => expect(api.createTasksBatch).toHaveBeenCalledTimes(1));
    const requests: SentRequest[] = api.createTasksBatch.mock.calls[0][0].requests;
    expect(requests.map((r) => [r.test_uuid, r.agent_ids])).toEqual([
      ['t1', ['a1', 'a2']],
      ['t2', ['a1']],
    ]);
    expect(requests.map((r) => r.test_name)).toEqual(['Test One', 'Test Two']);
    expect(await screen.findByText('Created 3 task(s) for 2 agent(s)')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View in Tasks' })).toHaveAttribute('href', '/tasks');
    expect(screen.getByText('The list updates when the results arrive.')).toBeInTheDocument();
  });

  it('unticking a host and removing a test change what is sent', async () => {
    api.createTasks.mockResolvedValue(['k1']);
    renderPane();
    await enabledButton('Execute (3)');

    await userEvent.click(screen.getByRole('checkbox', { name: /host-2/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove Test Two' }));
    await userEvent.click(await enabledButton('Execute (1)'));

    await waitFor(() => expect(api.createTasks).toHaveBeenCalledTimes(1));
    expect(api.createTasks.mock.calls[0][0]).toMatchObject({ test_uuid: 't1', agent_ids: ['a1'] });
    expect(api.createTasksBatch).not.toHaveBeenCalled();
  });

  it('a test with every host unticked is not sent', async () => {
    api.createTasks.mockResolvedValue(['k1', 'k2']);
    renderPane();
    await enabledButton('Execute (3)');

    const testTwo = screen.getByRole('group', { name: 'Test Two' });
    await userEvent.click(within(testTwo).getByRole('checkbox', { name: /host-1/ }));
    await userEvent.click(await enabledButton('Execute (2)'));

    await waitFor(() => expect(api.createTasks).toHaveBeenCalledTimes(1));
    expect(api.createTasks.mock.calls[0][0]).toMatchObject({ test_uuid: 't1', agent_ids: ['a1', 'a2'] });
    expect(api.createTasksBatch).not.toHaveBeenCalled();
  });

  it('an already-queued host starts unticked', async () => {
    api.getTestRecency.mockResolvedValue({
      testUuids: ['t1', 't2'],
      runs: [{ agent_id: 'a2', test_uuid: 't1', last_run_at: null, queued: true }],
      agents: [],
    });
    renderPane();

    await enabledButton('Execute (2)');
    expect(screen.getByText('already queued')).toBeInTheDocument();
    const queued = screen.getByRole('checkbox', { name: /host-2/ });
    expect(queued).not.toBeChecked();

    await userEvent.click(queued);
    await enabledButton('Execute (3)');
  });

  it('lists what is left out', async () => {
    renderPane({
      tests: [
        { testUuid: 't1', testName: 'Test One', hostnames: ['host-1', 'host-2', 'gone'] },
        { testUuid: 't2', testName: 'Test Two', hostnames: ['host-1'] },
        { testUuid: 'tx', testName: 'Old Test', hostnames: ['host-1'] },
      ],
      runs: 5,
    });

    await enabledButton('Execute (3)');
    expect(screen.getByText('Left out (2)')).toBeInTheDocument();
    expect(screen.getByText('no active agent with this name')).toBeInTheDocument();
    expect(screen.getByText('not in the test library')).toBeInTheDocument();
  });

  it('nothing selectable disables Execute and says why', async () => {
    renderPane({
      tests: [
        { testUuid: 't1', testName: 'Test One', hostnames: ['nowhere-1'] },
        { testUuid: 't2', testName: 'Test Two', hostnames: ['nowhere-2'] },
      ],
      runs: 2,
    });

    expect(await screen.findByText('Nothing in this list can be re-tested from here.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Execute/ })).toBeDisabled();
  });

  it('a failed load is an error, not a list of left-out runs', async () => {
    const error = "Couldn't load the agents and tests for this re-test, try again later";

    api.listAgents.mockRejectedValue(new Error('down'));
    const first = renderPane();
    expect(await screen.findByText(error)).toBeInTheDocument();
    expect(screen.queryByText(/Left out/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Execute/ })).not.toBeInTheDocument();
    first.unmount();

    api.listAgents.mockResolvedValue({ agents: [agent('a1', 'host-1'), agent('a2', 'host-2')], total: 2 });
    api.getAllTests.mockRejectedValue(new Error('down'));
    renderPane();
    expect(await screen.findByText(error)).toBeInTheDocument();
    expect(screen.queryByText(/Left out/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Execute/ })).not.toBeInTheDocument();
  });

  it('reads every page of agents', async () => {
    const others = Array.from({ length: 1000 }, (_, i) => agent(`o${i}`, `other-${i}`));
    api.listAgents
      .mockResolvedValueOnce({ agents: others, total: 1001 })
      .mockResolvedValueOnce({ agents: [agent('a1', 'host-1')], total: 1001 });
    renderPane();

    expect((await screen.findAllByRole('checkbox', { name: /host-1/ })).length).toBeGreaterThan(0);
    expect(api.listAgents).toHaveBeenCalledTimes(2);
    expect(api.listAgents.mock.calls[1][0]).toMatchObject({ status: 'active', limit: 1000, offset: 1000 });
  });

  it('asks for recency in chunks of 100 tests', async () => {
    const many = Array.from({ length: 150 }, (_, i) => libTest(`u${i}`, `Test ${i}`));
    api.getAllTests.mockResolvedValue(many);
    renderPane({
      tests: many.map((t) => ({ testUuid: t.uuid, testName: t.name, hostnames: ['host-1'] })),
      runs: 150,
    });

    await waitFor(() => expect(api.getTestRecency).toHaveBeenCalledTimes(2));
    expect(api.getTestRecency.mock.calls.map((c) => (c[0] as string[]).length)).toEqual([100, 50]);
    await enabledButton('Execute (150)');
  });

  it('an unbuilt test with a ticked host blocks Execute', async () => {
    api.getBuildInfo.mockImplementation(async (uuid: string) =>
      uuid === 't2' ? { exists: false } : { exists: true, filename: `${uuid}.exe` },
    );
    renderPane();

    expect(await screen.findByText('Build required')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Execute (3)' })).toBeDisabled();

    await userEvent.click(screen.getByRole('button', { name: 'Remove Test Two' }));
    await enabledButton('Execute (2)');
  });

  it('a test that needs Azure blocks Execute only while a host is ticked for it', async () => {
    api.getAllTests.mockResolvedValue([
      libTest('t1', 'Test One'),
      { ...libTest('t2', 'Test Two'), subcategory: 'identity-tenant' },
    ]);
    renderPane();

    expect(await screen.findByText('Azure credentials not configured')).toBeInTheDocument();
    const execute = await screen.findByRole('button', { name: 'Execute (3)' });
    await waitFor(() => expect(screen.queryByText('Checking builds...')).not.toBeInTheDocument());
    expect(execute).toBeDisabled();

    const testTwo = screen.getByRole('group', { name: 'Test Two' });
    await userEvent.click(within(testTwo).getByRole('checkbox', { name: /host-1/ }));
    await enabledButton('Execute (2)');
  });

  it('a part-way failure keeps only the unsent tests', async () => {
    caps.preExecutionNotices = false;
    api.createTasks.mockImplementation(async (req: { test_uuid: string }) => {
      if (req.test_uuid === 't1') return ['k1', 'k2'];
      throw new Error('No binary');
    });
    renderPane();

    await userEvent.click(await enabledButton('Execute (3)'));

    expect(
      await screen.findByText('Created 2 task(s) for 1 test(s). Then a request failed: No binary. 1 test(s) were not sent.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Test One')).not.toBeInTheDocument();
    expect(screen.getByText('Test Two')).toBeInTheDocument();
    await enabledButton('Execute (1)');
  });

  it('one click, one dispatch', async () => {
    api.createTasksBatch.mockReturnValue(new Promise(() => {}));
    renderPane();

    const execute = await enabledButton('Execute (3)');
    // Two clicks in one tick: the button is not disabled yet, so the guard is what stops the second.
    act(() => {
      fireEvent.click(execute);
      fireEvent.click(execute);
    });

    expect(api.createTasksBatch).toHaveBeenCalledTimes(1);
  });

  it('says when the plan is truncated', async () => {
    renderPane({ ...PLAN, truncated: true, runs: 6200 });

    // The plan holds 3 runs (its hostnames), of 6,200 in the list.
    expect(await screen.findByText('Showing the first 3 of 6,200 runs.')).toBeInTheDocument();
  });
  it('says how many runs a large truncated plan holds', async () => {
    renderPane({
      tests: [{ testUuid: 't1', testName: 'Test One', hostnames: Array.from({ length: 1200 }, (_, i) => `h-${i}`) }],
      runs: 6200,
      truncated: true,
    });

    expect(await screen.findByText('Showing the first 1,200 of 6,200 runs.')).toBeInTheDocument();
  });

  it('cannot be closed while it is sending, and shows the outcome when the sending ends', async () => {
    const sending = deferred<string[][]>();
    api.createTasksBatch.mockReturnValue(sending.promise);
    const onClose = vi.fn();
    renderPane(PLAN, { onClose });

    await userEvent.click(await enabledButton('Execute (3)'));
    await screen.findByRole('button', { name: 'Creating...' });

    await userEvent.keyboard('{Escape}');
    fireEvent.click(screen.getByTestId('retest-backdrop'));
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => { sending.resolve([['k1', 'k2'], ['k3']]); });
    expect(await screen.findByText('Created 3 task(s) for 2 agent(s)')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps the build control when the last host of an unbuilt test is unticked', async () => {
    api.getBuildInfo.mockImplementation(async (uuid: string) =>
      uuid === 't2' ? { exists: false } : { exists: true, filename: `${uuid}.exe` },
    );
    renderPane();

    expect(await screen.findByText('Build required')).toBeInTheDocument();
    const testTwo = screen.getByRole('group', { name: 'Test Two' });
    await userEvent.click(within(testTwo).getByRole('checkbox', { name: /host-1/ }));

    await enabledButton('Execute (2)');
    expect(within(testTwo).getByText('Build required')).toBeInTheDocument();
  });

  it('every host already queued: nothing is selected and Execute is disabled', async () => {
    api.getTestRecency.mockResolvedValue({
      testUuids: ['t1', 't2'],
      runs: [
        { agent_id: 'a1', test_uuid: 't1', last_run_at: null, queued: true },
        { agent_id: 'a2', test_uuid: 't1', last_run_at: null, queued: true },
        { agent_id: 'a1', test_uuid: 't2', last_run_at: null, queued: true },
      ],
      agents: [],
    });
    renderPane();

    expect(await screen.findByText('Nothing is selected. Tick a host to re-test it.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Checking builds...')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Execute (0)' })).toBeDisabled();
  });

  it('a throwing onTasksCreated still shows the outcome and takes the sent tests out', async () => {
    caps.preExecutionNotices = false;
    api.createTasks.mockImplementation(async (req: { test_uuid: string }) => {
      if (req.test_uuid === 't1') return ['k1', 'k2'];
      throw new Error('No binary');
    });
    const onTasksCreated = vi.fn(() => { throw new Error('refresh failed'); });
    renderPane(PLAN, { onTasksCreated });

    await userEvent.click(await enabledButton('Execute (3)'));

    expect(
      await screen.findByText('Created 2 task(s) for 1 test(s). Then a request failed: No binary. 1 test(s) were not sent.'),
    ).toBeInTheDocument();
    expect(onTasksCreated).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Test One')).not.toBeInTheDocument();
    expect(screen.getByText('Test Two')).toBeInTheDocument();
  });

  it('a throwing onTasksCreated after a full success still shows the success', async () => {
    api.createTasksBatch.mockResolvedValue([['k1', 'k2'], ['k3']]);
    renderPane(PLAN, { onTasksCreated: () => { throw new Error('refresh failed'); } });

    await userEvent.click(await enabledButton('Execute (3)'));

    expect(await screen.findByText('Created 3 task(s) for 2 agent(s)')).toBeInTheDocument();
  });

  it('hides the test and run count after a full success', async () => {
    api.createTasksBatch.mockResolvedValue([['k1', 'k2'], ['k3']]);
    renderPane();
    await enabledButton('Execute (3)');
    expect(screen.getByText('2 test(s) · 3 run(s)')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Execute (3)' }));

    expect(await screen.findByText('Created 3 task(s) for 2 agent(s)')).toBeInTheDocument();
    expect(screen.queryByText(/test\(s\) · .* run\(s\)/)).not.toBeInTheDocument();
  });

  it('moves focus into the pane, named by its title, and gives it back on close', async () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    const { rerender } = renderPane();

    const dialog = screen.getByRole('dialog', { name: 'Re-test · Not re-tested' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    await enabledButton('Execute (3)');

    rerender(
      <MemoryRouter>
        <RetestDrawer open={false} onClose={() => {}} title="Not re-tested" plan={PLAN} />
      </MemoryRouter>,
    );
    expect(opener).toHaveFocus();
    opener.remove();
  });

  it('an empty test library is a failed load', async () => {
    api.getAllTests.mockResolvedValue([]);
    renderPane();

    expect(await screen.findByText("Couldn't load the agents and tests for this re-test, try again later")).toBeInTheDocument();
    expect(screen.queryByText(/Left out/)).not.toBeInTheDocument();
    expect(screen.queryByText('not in the test library')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Execute/ })).not.toBeInTheDocument();
  });

  it('asks for build info only for tests with a matched host', async () => {
    renderPane({
      tests: [
        { testUuid: 't1', testName: 'Test One', hostnames: ['host-1'] },
        { testUuid: 't2', testName: 'Test Two', hostnames: ['nowhere'] },
      ],
      runs: 2,
    });

    await enabledButton('Execute (1)');
    expect(api.getBuildInfo.mock.calls.map((c) => c[0])).toEqual(['t1']);
  });

  it('starts collapsed when the plan has more than 200 hosts', async () => {
    const agents = Array.from({ length: 201 }, (_, i) => agent(`a${i}`, `h-${i}`));
    api.listAgents.mockResolvedValue({ agents, total: agents.length });
    renderPane({
      tests: [{ testUuid: 't1', testName: 'Test One', hostnames: agents.map((a) => a.hostname) }],
      runs: 201,
    });

    await enabledButton('Execute (201)');
    expect(screen.getByRole('button', { name: 'Test One', expanded: false })).toBeInTheDocument();
    expect(screen.queryAllByRole('checkbox', { name: /h-/ })).toHaveLength(0);
  });

  it('says when it could not check for queued runs', async () => {
    api.getTestRecency.mockRejectedValue(new Error('down'));
    renderPane();

    await enabledButton('Execute (3)');
    expect(screen.getByText("Couldn't check for queued runs.")).toBeInTheDocument();
  });

  it('closed and opened again, it starts from the initial selection', async () => {
    const { rerender } = renderPane();
    await enabledButton('Execute (3)');
    await userEvent.click(screen.getByRole('checkbox', { name: /host-2/ }));
    await enabledButton('Execute (2)');

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const pane = (open: boolean) => (
      <MemoryRouter>
        <RetestDrawer open={open} onClose={() => {}} title="Not re-tested" plan={PLAN} />
      </MemoryRouter>
    );
    rerender(pane(false));
    rerender(pane(true));

    await enabledButton('Execute (3)');
    expect(screen.getByRole('checkbox', { name: /host-2/ })).toBeChecked();
  });
});
