import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ProposalDetail, ProposalSummary } from '@/services/api/runReadings';

// The Proposals tab: what readings propose, for the people who judge them.
// What it lists, what it shows of one proposal, and that a judgment is only a record.

const api = vi.hoisted(() => ({ listProposals: vi.fn(), getProposal: vi.fn(), reviewProposal: vi.fn() }));
vi.mock('@/services/api/runReadings', () => ({ runReadingsApi: api }));
const env = vi.hoisted(() => ({ canJudge: true, asked: [] as string[][], sessionKind: 'user' }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  useCurrentUser: () => ({ sessionKind: env.sessionKind }),
}));
vi.mock('@/hooks/useAppRole', () => ({
  useHasPermission: (...permissions: string[]) => { env.asked.push(permissions); return env.canJudge; },
}));
// The reading card's module brings its own hook; only its two pure helpers are used here.
vi.mock('@/components/readings/useRunReading', () => ({ useRunReading: () => ({ state: 'none' }) }));

const { default: ProposalsTab } = await import('../ProposalsTab');
const { PROPOSALS_NOTE } = await import('@/components/readings/proposalWords');

const summary = (over: Partial<ProposalSummary> = {}): ProposalSummary => ({
  reading_id: 7, task_id: 'task-1', test: 'Encrypted tunnel C2', host: 'WS-014', read_at: '2026-12-19T10:32:00.000Z',
  model: 'claude-opus-5-5', rule_state: 'detected', kind: 'stopped_by_control', stage: 2, weaker_to: 'not_applicable',
  check: { status: 'accepted', from: 'detected', to: 'prevented' }, toward_more_protection: true, review: null,
  ...over,
});
const detail = (over: Partial<ProposalDetail> = {}): ProposalDetail => ({
  ...summary(),
  latest: true,
  run: { status: 'completed', started_at: '2026-12-19T09:00:00.000Z', ended_at: '2026-12-19T09:04:00.000Z' },
  rule_reason: 'An alert named the run.',
  stages: [{ number: 1, exit_code: 101, report: 'ran' }, { number: 2, exit_code: 999, report: 'did_not_complete' }],
  proposal: { kind: 'stopped_by_control', stage: 2, weaker_to: 'not_applicable', reason: 'The alert is inside the run and names the stage.', evidence: ['E4'] },
  explanation: 'Stage 2 lost its connection [E3] and Defender raised an alert [E4].',
  cause_established: true,
  evidence: [
    { id: 'E3', kind: 'stdout', title: 'Output', text: 'connection reset', cited: false },
    { id: 'E4', kind: 'alert', title: 'Defender alert: custom network indicator', text: 'action: none', cited: true, in_run: true },
    { id: 'E5', kind: 'alert', title: 'Defender alert: older', text: 'action: blocked', cited: false, in_run: false, own_mitigation: true },
  ],
  review: null,
  ...over,
});
const COUNTS = { waiting: { accepted: 1, dropped: 1 }, reviewed: { right: 0, wrong: 0 }, toward_more: { right: 0, wrong: 0 } };
const open = async (name = 'Encrypted tunnel C2') => {
  // Two runs of one test are two rows with the same name: the first is the one opened.
  fireEvent.click((await screen.findAllByRole('button', { name }))[0]);
  return screen.findByTestId('proposal-check');
};

beforeEach(() => {
  vi.clearAllMocks();
  env.canJudge = true;
  env.asked = [];
  env.sessionKind = 'user';
  api.listProposals.mockResolvedValue({ proposals: [summary(), summary({ reading_id: 8, host: 'WS-020', check: { status: 'dropped', reason: 'stage_ran' }, toward_more_protection: false })], total: 2 });
  api.getProposal.mockResolvedValue(detail());
  api.reviewProposal.mockResolvedValue(detail({ review: { judgment: 'right', note: 'Checked the indicator', by: 'Ana Ruiz', at: '2026-12-19T11:00:00.000Z' } }));
});

describe('the list', () => {
  it('lists what waits, says what the tab is, and asks for the waiting proposals first', async () => {
    render(<ProposalsTab counts={COUNTS} onChanged={() => {}} />);
    await screen.findAllByRole('button', { name: 'Encrypted tunnel C2' });
    expect(api.listProposals).toHaveBeenCalledWith({ state: 'waiting', check: 'all', limit: 25, offset: 0 });
    expect(screen.getByText(PROPOSALS_NOTE)).toBeTruthy();
    expect(screen.getByTestId('proposal-counts')).toHaveTextContent('2 proposals wait for a judgment, 1 of them passing the check.');
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('WS-014');
    expect(rows[0]).toHaveTextContent('Detected');
    expect(rows[0]).toHaveTextContent('A security control stopped stage 2');
    expect(rows[0]).toHaveTextContent('Passes the check: Detected to Prevented');
    expect(rows[0]).toHaveTextContent('Waiting');
    expect(rows[1]).toHaveTextContent('Does not pass the check: the stage ran to the end (exit 101), so it was not stopped');
  });

  it('asks again when a filter changes, from the first page', async () => {
    render(<ProposalsTab counts={null} onChanged={() => {}} />);
    await screen.findAllByRole('button', { name: 'Encrypted tunnel C2' });
    fireEvent.click(screen.getByRole('button', { name: 'Judged' }));
    await waitFor(() => expect(api.listProposals).toHaveBeenLastCalledWith({ state: 'reviewed', check: 'all', limit: 25, offset: 0 }));
    fireEvent.click(screen.getByRole('button', { name: 'Passed the check' }));
    await waitFor(() => expect(api.listProposals).toHaveBeenLastCalledWith({ state: 'reviewed', check: 'accepted', limit: 25, offset: 0 }));
  });

  it('pages through a long list', async () => {
    api.listProposals.mockResolvedValue({ proposals: [summary()], total: 60 });
    render(<ProposalsTab counts={null} onChanged={() => {}} />);
    await screen.findByText('Page 1 of 3 (60 total)');
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(api.listProposals).toHaveBeenLastCalledWith({ state: 'waiting', check: 'all', limit: 25, offset: 25 }));
  });

  it('says what a proposal toward a lower verdict would make the run read', async () => {
    api.listProposals.mockResolvedValue({ proposals: [summary({ kind: 'weaker', stage: 0, weaker_to: 'unprotected', check: { status: 'accepted', from: 'detected', to: 'unprotected' }, toward_more_protection: false })], total: 1 });
    render(<ProposalsTab counts={null} onChanged={() => {}} />);
    expect((await screen.findAllByRole('row'))[1]).toHaveTextContent('it should read Unprotected');
  });

  it('says so when nothing waits, and when the list cannot be loaded', async () => {
    api.listProposals.mockResolvedValue({ proposals: [], total: 0 });
    const { unmount } = render(<ProposalsTab counts={null} onChanged={() => {}} />);
    await screen.findByText('No proposal waits for a judgment.');
    unmount();
    api.listProposals.mockRejectedValue(new Error('down'));
    render(<ProposalsTab counts={null} onChanged={() => {}} />);
    await screen.findByText('The proposals could not be loaded.');
  });

  it('shows who judged a proposal', async () => {
    api.listProposals.mockResolvedValue({ proposals: [summary({ review: { judgment: 'wrong', by: 'Ana Ruiz', at: '2026-12-19T11:00:00.000Z' } })], total: 1 });
    render(<ProposalsTab counts={null} onChanged={() => {}} />);
    expect((await screen.findAllByRole('row'))[1]).toHaveTextContent('Wrong · Ana Ruiz');
  });
});

describe('one proposal', () => {
  it('shows the verdict by rule, the proposal, the check, the reason, the stages and the evidence', async () => {
    render(<ProposalsTab counts={null} onChanged={() => {}} />);
    const check = await open();
    expect(api.getProposal).toHaveBeenCalledWith(7);
    expect(check).toHaveTextContent('Passes the check: Detected to Prevented.');
    expect(check).toHaveTextContent('It cannot tell whether an alert inside the run is about the run: that is yours to judge.');
    const panel = within(screen.getByTestId('proposal-detail'));
    expect(panel.getByText('Encrypted tunnel C2 on WS-014')).toBeTruthy();
    expect(panel.getByText('An alert named the run.')).toBeTruthy();
    expect(panel.getByText('The alert is inside the run and names the stage.')).toBeTruthy();
    expect(panel.getByText(/written by a model · claude-opus-5-5/)).toBeTruthy();
    expect(panel.getByText('Stage 2: exit 999 (did not complete)')).toBeTruthy();
    const items = within(panel.getByRole('list', { name: 'Evidence' })).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[1]).toHaveTextContent('E4 Defender alert: custom network indicator · cited by the proposal · inside the run');
    expect(items[1].querySelector('details')?.open).toBe(true);
    expect(items[0].querySelector('details')?.open).toBe(false);
    expect(items[2]).toHaveTextContent("outside the run, Achilles' own action");
  });

  it('records a judgment with the note, shows it, and tells the page the counts changed', async () => {
    const onChanged = vi.fn();
    render(<ProposalsTab counts={null} onChanged={onChanged} />);
    await open();
    expect(screen.getByText('Your judgment is recorded with your name. It does not change the verdict or the score.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Note (optional)'), { target: { value: '  Checked the indicator ' } });
    fireEvent.click(screen.getByRole('button', { name: 'The proposal is right' }));
    await screen.findByTestId('proposal-judgment');
    expect(api.reviewProposal).toHaveBeenCalledWith(7, 'right', 'Checked the indicator');
    expect(screen.getByTestId('proposal-judgment')).toHaveTextContent('Judged right by Ana Ruiz');
    expect(screen.getByTestId('proposal-judgment')).toHaveTextContent('Checked the indicator');
    expect(onChanged).toHaveBeenCalledTimes(1);
    // The list is read again, so a judged proposal leaves the waiting list.
    await waitFor(() => expect(api.listProposals).toHaveBeenCalledTimes(2));
  });

  it('goes back from an emptied last page after a judgment', async () => {
    let judged = false;
    api.listProposals.mockImplementation(async ({ offset }: { offset: number }) => {
      if (offset === 0) return { proposals: [summary({ reading_id: 1 })], total: judged ? 25 : 26 };
      return judged ? { proposals: [], total: 25 } : { proposals: [summary()], total: 26 };
    });
    api.reviewProposal.mockImplementation(async () => { judged = true; return detail({ review: { judgment: 'right', note: null, by: 'Ana Ruiz', at: '2026-12-19T11:00:00.000Z' } }); });
    render(<ProposalsTab counts={null} onChanged={() => {}} />);
    await screen.findByText('Page 1 of 2 (26 total)');
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByText('Page 2 of 2 (26 total)');
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'The proposal is right' }));
    await screen.findByTestId('proposal-judgment');
    // 25 still wait: the list shows them, not "No proposal waits".
    await waitFor(() => expect(api.listProposals).toHaveBeenLastCalledWith({ state: 'waiting', check: 'all', limit: 25, offset: 0 }));
    await screen.findAllByRole('row');
    expect(screen.queryByText('No proposal waits for a judgment.')).toBeNull();
    // The proposal just judged stays open.
    expect(screen.getByTestId('proposal-judgment')).toHaveTextContent('Judged right by Ana Ruiz');
  });

  it('never shows one proposal\'s late answer on another', async () => {
    api.getProposal.mockImplementation(async (id: number) => detail({ reading_id: id, host: id === 7 ? 'WS-014' : 'WS-020' }));
    let answer: (d: ProposalDetail) => void = () => {};
    api.reviewProposal.mockImplementation(() => new Promise<ProposalDetail>((resolve) => { answer = resolve; }));
    render(<ProposalsTab counts={null} onChanged={() => {}} />);
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'The proposal is right' }));
    // Before the judgment of the first answers, the second is opened.
    fireEvent.click(screen.getAllByRole('button', { name: 'Encrypted tunnel C2' })[1]);
    await screen.findByText('Encrypted tunnel C2 on WS-020');
    await act(async () => { answer(detail({ review: { judgment: 'right', note: null, by: 'Ana Ruiz', at: '2026-12-19T11:00:00.000Z' } })); });
    expect(screen.getByText('Encrypted tunnel C2 on WS-020')).toBeTruthy();
    expect(screen.queryByTestId('proposal-judgment')).toBeNull();
    expect(screen.getByRole('button', { name: 'The proposal is right' })).toBeEnabled();
  });

  it('starts a second judgment with an empty note, and says it replaces the first', async () => {
    api.getProposal.mockResolvedValue(detail({ review: { judgment: 'wrong', note: 'Audit mode only', by: '', at: '2026-12-19T11:00:00.000Z' } }));
    render(<ProposalsTab counts={null} onChanged={() => {}} />);
    await open();
    // A reviewer whose name could not be looked up is not shown by an id.
    expect(screen.getByTestId('proposal-judgment')).toHaveTextContent('Judged wrong by a reviewer');
    expect(screen.getByTestId('proposal-judgment')).toHaveTextContent('Audit mode only');
    expect(screen.getByLabelText('Note (optional)')).toHaveValue('');
    expect(screen.getByText(/replaces the one above, note included/)).toBeTruthy();
  });

  it('offers no judgment in a break-glass session, which the server would refuse', async () => {
    env.sessionKind = 'break_glass';
    render(<ProposalsTab counts={null} onChanged={() => {}} />);
    await open();
    expect(screen.queryByRole('button', { name: 'The proposal is right' })).toBeNull();
    expect(screen.queryByLabelText('Note (optional)')).toBeNull();
  });

  it('shows the server\'s reason when a judgment is refused, and records nothing', async () => {
    api.reviewProposal.mockRejectedValue({ response: { data: { error: 'This run has a later reading, made on newer evidence. Judge that one.' } } });
    const onChanged = vi.fn();
    render(<ProposalsTab counts={null} onChanged={onChanged} />);
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'The proposal is wrong' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This run has a later reading');
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('offers no judgment to a user who may only read, on a reading the run has a later one for, or on an unreadable check', async () => {
    env.canJudge = false;
    const { unmount } = render(<ProposalsTab counts={null} onChanged={() => {}} />);
    await open();
    expect(screen.queryByRole('button', { name: 'The proposal is right' })).toBeNull();
    expect(env.asked[0]).toEqual(['analytics:proposals:write']);
    unmount();

    env.canJudge = true;
    api.getProposal.mockResolvedValue(detail({ latest: false }));
    const second = render(<ProposalsTab counts={null} onChanged={() => {}} />);
    await open();
    expect(screen.getByText(/This run has a later reading/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'The proposal is right' })).toBeNull();
    second.unmount();

    api.getProposal.mockResolvedValue(detail({ check: { status: 'unknown' } }));
    render(<ProposalsTab counts={null} onChanged={() => {}} />);
    await open();
    expect(screen.getByText('A proposal whose check could not be read cannot be judged.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'The proposal is right' })).toBeNull();
  });

  it('says so when the proposal cannot be loaded, and closes', async () => {
    api.getProposal.mockRejectedValue(new Error('down'));
    render(<ProposalsTab counts={null} onChanged={() => {}} />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Encrypted tunnel C2' }))[0]);
    await screen.findByText('The proposal could not be loaded.');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByTestId('proposal-detail')).toBeNull();
  });
});
