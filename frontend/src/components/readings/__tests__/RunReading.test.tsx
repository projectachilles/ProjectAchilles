import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { RunReading as Reading } from '@/services/api/runReadings';

// The reading card: a model's explanation of one run, beside the verdict.
// When it asks, what it shows, and what it never claims.

// `getReading` answers with the reading alone; the client adds whether readings are on (`env.enabled`).
const getReading = vi.fn();
const env = vi.hoisted(() => ({ served: true, allowed: true, enabled: false, asked: [] as string[][] }));
vi.mock('@/services/api/runReadings', () => ({
  runReadingsApi: { getReading: async (...args: unknown[]) => ({ reading: await getReading(...args), enabled: env.enabled }) },
}));
vi.mock('@/hooks/useCapabilities', () => ({ useCapabilities: () => ({ runReadings: env.served }) }));
vi.mock('@/hooks/useAppRole', () => ({
  useHasPermission: (...permissions: string[]) => { env.asked.push(permissions); return env.allowed; },
}));
const polls = vi.hoisted(() => new Map<number, () => void>());
vi.mock('@/hooks/usePolling', () => ({
  usePolling: (callback: () => void, intervalMs: number) => { polls.set(intervalMs, callback); },
}));

const { RunReading, READING_NOTE, UNSUPPORTED_NOTE, alertFacts, withCitations } = await import('../RunReading');
const { RUN_READING_REFRESH_MS, RUN_READING_SLOW_EVERY, RUN_READING_SLOW_MINUTES } = await import('../useRunReading');

const read = (over: Partial<Extract<Reading, { state: 'read' }>> = {}): Reading => ({
  state: 'read',
  text: 'Stage 1 ran on WS-014 [E1]. Stage 2 lost its connection [E2, E3].',
  cause_established: true,
  unsupported: false,
  cited: [
    { id: 'E1', kind: 'test', title: 'The test' },
    { id: 'E2', kind: 'stage', title: 'Stage 2: Tunnel' },
    { id: 'E3', kind: 'stdout', title: 'Output' },
  ],
  model: 'claude-opus-5-5',
  read_at: '2026-12-19T10:32:00.000Z',
  ...over,
});
const card = () => screen.getByTestId('run-reading');
const tick = () => act(() => { polls.get(RUN_READING_REFRESH_MS)?.(); });

beforeEach(() => {
  getReading.mockReset();
  getReading.mockResolvedValue(read());
  env.served = true;
  env.allowed = true;
  env.enabled = false;
  env.asked = [];
  polls.clear();
});

describe('what it shows', () => {
  it('shows the explanation, the evidence it cites, the model and that a model wrote it', async () => {
    render(<RunReading taskId="task-1" />);

    await screen.findByTestId('run-reading');
    expect(getReading).toHaveBeenCalledWith('task-1');
    expect(card()).toHaveTextContent('Stage 1 ran on WS-014 [E1]. Stage 2 lost its connection [E2, E3].');
    expect(card()).toHaveTextContent('written by a model · claude-opus-5-5');
    const cited = within(screen.getByRole('list', { name: 'Evidence cited' })).getAllByRole('listitem');
    expect(cited.map((li) => li.textContent)).toEqual(['E1The test', 'E2Stage 2: Tunnel', 'E3Output']);
    expect(card()).toHaveTextContent(READING_NOTE);
  });

  it('says it does not change the verdict or the score', () => {
    expect(READING_NOTE).toMatch(/does not change the verdict or the score/);
  });

  it('names the cited item on a citation', async () => {
    render(<RunReading taskId="task-1" />);
    await screen.findByTestId('run-reading');
    expect(screen.getByText('[E1]')).toHaveAttribute('title', 'E1: The test');
    expect(screen.getByText('[E2, E3]')).toHaveAttribute('title', 'E2: Stage 2: Tunnel\nE3: Output');
  });

  it('says so when the model could not tell why the run did not complete', async () => {
    getReading.mockResolvedValue(read({ cause_established: false }));
    render(<RunReading taskId="task-1" />);
    expect(await screen.findByText('The model could not tell from the evidence why the run did not complete.')).toBeInTheDocument();
  });

  it('says of a cited alert whether it is inside the run, and whose action it was', async () => {
    getReading.mockResolvedValue(read({
      text: 'Blocked [E4]; an earlier alert [E5]; our own [E6].',
      cited: [
        { id: 'E4', kind: 'alert', title: 'Defender alert: Tunnel blocked', in_run: true },
        { id: 'E5', kind: 'alert', title: 'Defender alert: Morning scan', in_run: false },
        { id: 'E6', kind: 'alert', title: 'SentinelOne threat', in_run: true, own_mitigation: true },
        { id: 'E1', kind: 'test', title: 'The test' },
      ],
    }));
    render(<RunReading taskId="task-1" />);
    await screen.findByTestId('run-reading');
    const cited = within(screen.getByRole('list', { name: 'Evidence cited' })).getAllByRole('listitem');
    expect(cited.map((li) => li.textContent)).toEqual([
      'E4Defender alert: Tunnel blocked· inside the run',
      'E5Defender alert: Morning scan· outside the run',
      "E6SentinelOne threat· inside the run, Achilles' own action",
      'E1The test',
    ]);
  });

  it('reads an alert with no flag as outside the run, and says nothing of an item that is no alert', () => {
    expect(alertFacts({ id: 'E4', kind: 'alert', title: 't' })).toBe('outside the run');
    expect(alertFacts({ id: 'E2', kind: 'stage', title: 't', in_run: true })).toBeNull();
  });

  it('says so when the console\'s own check does not support what the reading concludes', async () => {
    getReading.mockResolvedValue(read({ unsupported: true }));
    render(<RunReading taskId="task-1" />);
    expect(await screen.findByTestId('reading-unsupported')).toHaveTextContent(UNSUPPORTED_NOTE);
    expect(UNSUPPORTED_NOTE).toMatch(/Go by the verdict/);
  });

  it('does not say it otherwise', async () => {
    render(<RunReading taskId="task-1" />);
    await screen.findByTestId('run-reading');
    expect(screen.queryByTestId('reading-unsupported')).toBeNull();
  });

  it('shows no list when the text cites nothing', async () => {
    getReading.mockResolvedValue(read({ text: 'It ran.', cited: [] }));
    render(<RunReading taskId="task-1" />);
    await screen.findByTestId('run-reading');
    expect(screen.queryByRole('list', { name: 'Evidence cited' })).toBeNull();
  });

  it('says a reading is awaited, and that the model declined, in plain words', async () => {
    getReading.mockResolvedValue({ state: 'waiting' });
    const { unmount } = render(<RunReading taskId="task-1" />);
    expect(await screen.findByText('No reading yet. One is on its way.')).toBeInTheDocument();
    unmount();

    getReading.mockResolvedValue({ state: 'refused', model: 'claude-opus-5-5', read_at: '2026-12-19T10:32:00.000Z' });
    render(<RunReading taskId="task-2" />);
    expect(await screen.findByText('The model declined to read this run. The verdict is not affected.')).toBeInTheDocument();
  });

  it('draws only what it is given as text: markup in a reading is not rendered', async () => {
    getReading.mockResolvedValue(read({ text: 'Ran <img src=x onerror=alert(1)> [E1] <b>bold</b>' }));
    render(<RunReading taskId="task-1" />);
    await screen.findByTestId('run-reading');
    expect(card().querySelector('img, b')).toBeNull();
    expect(card()).toHaveTextContent('<b>bold</b>');
  });
});

describe('when it shows nothing', () => {
  it('shows nothing and asks nothing without a task', () => {
    const { container } = render(<RunReading taskId={null} />);
    expect(container).toBeEmptyDOMElement();
    expect(getReading).not.toHaveBeenCalled();
  });

  it('shows nothing and asks nothing on a server without readings', () => {
    env.served = false;
    const { container } = render(<RunReading taskId="task-1" />);
    expect(container).toBeEmptyDOMElement();
    expect(getReading).not.toHaveBeenCalled();
  });

  it('shows nothing and asks nothing for a user who may not read tasks and Analytics', () => {
    env.allowed = false;
    const { container } = render(<RunReading taskId="task-1" />);
    expect(container).toBeEmptyDOMElement();
    expect(getReading).not.toHaveBeenCalled();
    expect(env.asked[0]).toEqual(['endpoints:tasks:read', 'analytics:dashboards:read']);
  });

  it('shows nothing for a run with no reading, and nothing while it loads', async () => {
    getReading.mockResolvedValue(null);
    const { container } = render(<RunReading taskId="task-1" />);
    expect(container).toBeEmptyDOMElement();
    await waitFor(() => expect(getReading).toHaveBeenCalled());
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });

  it('shows nothing for a result that is no task\'s (the server answers 404)', async () => {
    getReading.mockRejectedValue({ response: { status: 404 } });
    const { container } = render(<RunReading taskId="not-a-task" />);
    await waitFor(() => expect(getReading).toHaveBeenCalled());
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });

  it('says the reading could not be loaded on any other error', async () => {
    getReading.mockRejectedValue({ response: { status: 500 } });
    render(<RunReading taskId="task-1" />);
    expect(await screen.findByText('The reading could not be loaded.')).toBeInTheDocument();
  });
});

describe('when it asks', () => {
  it('asks again each minute only while a reading is awaited', async () => {
    getReading.mockResolvedValue({ state: 'waiting' });
    render(<RunReading taskId="task-1" />);
    await screen.findByText(/No reading yet/);
    expect(getReading).toHaveBeenCalledTimes(1);

    getReading.mockResolvedValue(read());
    tick();
    await screen.findByText(/Stage 1 ran on WS-014/);
    expect(getReading).toHaveBeenCalledTimes(2);

    tick();
    await act(async () => {});
    expect(getReading).toHaveBeenCalledTimes(2);
  });

  it('with readings on and no reading yet, asks again every fifth minute for half an hour, then stops', async () => {
    env.enabled = true;
    getReading.mockResolvedValue(null);
    const { container } = render(<RunReading taskId="task-1" />);
    await waitFor(() => expect(getReading).toHaveBeenCalledTimes(1));
    await act(async () => {});

    for (let minute = 1; minute <= RUN_READING_SLOW_MINUTES + 20; minute += 1) {
      tick();
      await act(async () => {});
    }
    expect(getReading).toHaveBeenCalledTimes(1 + RUN_READING_SLOW_MINUTES / RUN_READING_SLOW_EVERY);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the card once the run is on its way, without the run being opened again', async () => {
    env.enabled = true;
    getReading.mockResolvedValue(null);
    render(<RunReading taskId="task-1" />);
    await waitFor(() => expect(getReading).toHaveBeenCalledTimes(1));
    await act(async () => {});
    getReading.mockResolvedValue({ state: 'waiting' });
    for (let minute = 1; minute <= RUN_READING_SLOW_EVERY; minute += 1) tick();
    expect(await screen.findByText(/No reading yet/)).toBeInTheDocument();
  });

  it('with readings off, never asks again for a run with no reading', async () => {
    getReading.mockResolvedValue(null);
    render(<RunReading taskId="task-1" />);
    await waitFor(() => expect(getReading).toHaveBeenCalledTimes(1));
    await act(async () => {});
    for (let minute = 1; minute <= 40; minute += 1) tick();
    await act(async () => {});
    expect(getReading).toHaveBeenCalledTimes(1);
  });

  it('counts the half hour from the run shown, not from the one before it', async () => {
    env.enabled = true;
    getReading.mockResolvedValue(null);
    const { rerender } = render(<RunReading taskId="a" />);
    await waitFor(() => expect(getReading).toHaveBeenCalledTimes(1));
    await act(async () => {});
    for (let minute = 1; minute <= RUN_READING_SLOW_MINUTES + 5; minute += 1) { tick(); await act(async () => {}); }
    const before = getReading.mock.calls.length;
    rerender(<RunReading taskId="b" />);
    await waitFor(() => expect(getReading).toHaveBeenCalledTimes(before + 1));
    await act(async () => {});
    for (let minute = 1; minute <= RUN_READING_SLOW_EVERY; minute += 1) { tick(); await act(async () => {}); }
    expect(getReading).toHaveBeenCalledTimes(before + 2);
    expect(getReading).toHaveBeenLastCalledWith('b');
  });

  it('asks again when what the page says changes with the run changes', async () => {
    getReading.mockResolvedValue(null);
    const { rerender } = render(<RunReading taskId="task-1" refreshKey="executing" />);
    await waitFor(() => expect(getReading).toHaveBeenCalledTimes(1));
    rerender(<RunReading taskId="task-1" refreshKey="executing" />);
    await act(async () => {});
    expect(getReading).toHaveBeenCalledTimes(1);
    getReading.mockResolvedValue(read());
    rerender(<RunReading taskId="task-1" refreshKey="completed" />);
    expect(await screen.findByText(/Stage 1 ran on WS-014/)).toBeInTheDocument();
    expect(getReading).toHaveBeenCalledTimes(2);
  });

  it('keeps what it had when a refresh fails', async () => {
    getReading.mockResolvedValue({ state: 'waiting' });
    render(<RunReading taskId="task-1" />);
    await screen.findByText(/No reading yet/);
    getReading.mockRejectedValue({ response: { status: 502 } });
    tick();
    await waitFor(() => expect(getReading).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.getByText(/No reading yet/)).toBeInTheDocument();
  });

  it('asks for the new run when the run shown changes, and drops a late answer for the old one', async () => {
    let answerOld: (r: Reading) => void = () => {};
    getReading.mockImplementation((id: string) => (id === 'old'
      ? new Promise<Reading>((resolve) => { answerOld = resolve; })
      : Promise.resolve(read({ text: 'The new run [E1].' }))));
    const { rerender } = render(<RunReading taskId="old" />);
    rerender(<RunReading taskId="new" />);
    await screen.findByText(/The new run/);
    await act(async () => { answerOld(read({ text: 'The old run [E1].' })); });
    expect(screen.queryByText(/The old run/)).toBeNull();
    expect(screen.getByText(/The new run/)).toBeInTheDocument();
  });

  it('does not show one run\'s reading under another while the new one loads', async () => {
    getReading.mockImplementation((id: string) => (id === 'a' ? Promise.resolve(read({ text: 'Run A [E1].' })) : new Promise(() => {})));
    const { rerender, container } = render(<RunReading taskId="a" />);
    await screen.findByText(/Run A/);
    rerender(<RunReading taskId="b" />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('withCitations', () => {
  it('leaves a text with no citation whole', () => {
    const { container } = render(<p>{withCitations('Nothing cited here, not even E3.exe.', [])}</p>);
    expect(container.textContent).toBe('Nothing cited here, not even E3.exe.');
    expect(container.querySelector('span')).toBeNull();
  });

  it('names an id it has no item for by the id alone', () => {
    render(<p>{withCitations('See [E9].', [])}</p>);
    expect(screen.getByText('[E9]')).toHaveAttribute('title', 'E9');
  });
});
