import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ProposalDetail, ProposalSummary } from '@/services/api/runReadings';

// The Proposals tab: what readings propose, for the people who judge them.
// What it lists, what it shows of one proposal, and that a judgment is only a record.

const api = vi.hoisted(() => ({
  listProposals: vi.fn(), getProposal: vi.fn(), reviewProposal: vi.fn(),
  confirmProposal: vi.fn(), listOverrides: vi.fn(), getOverride: vi.fn(), revokeOverride: vi.fn(),
}));
vi.mock('@/services/api/runReadings', () => ({ runReadingsApi: api }));
const env = vi.hoisted(() => ({ canJudge: true, canConfirm: true, asked: [] as string[][], sessionKind: 'user' }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  useCurrentUser: () => ({ sessionKind: env.sessionKind }),
}));
vi.mock('@/hooks/useAppRole', () => ({
  useHasPermission: (...permissions: string[]) => {
    env.asked.push(permissions);
    return permissions.includes('analytics:proposals:confirm') ? env.canConfirm : env.canJudge;
  },
}));
// The reading card's module brings its own hook; only its two pure helpers are used here.
vi.mock('@/components/readings/useRunReading', () => ({ useRunReading: () => ({ state: 'none' }) }));

const { default: ProposalsTab } = await import('../ProposalsTab');
const { PROPOSALS_NOTE, PROPOSALS_NOTE_CONFIRMING } = await import('@/components/readings/proposalWords');
// What the page tells the tab about the server; a test names what it changes.
const SERVER = { review: true, confirming: false, counted: false, overrides: 0 };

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
  env.canConfirm = true;
  env.asked = [];
  env.sessionKind = 'user';
  api.listOverrides.mockResolvedValue({ overrides: [], total: 0 });
  api.listProposals.mockResolvedValue({ proposals: [summary(), summary({ reading_id: 8, host: 'WS-020', check: { status: 'dropped', reason: 'stage_ran' }, toward_more_protection: false })], total: 2 });
  api.getProposal.mockResolvedValue(detail());
  api.reviewProposal.mockResolvedValue(detail({ review: { judgment: 'right', note: 'Checked the indicator', by: 'Ana Ruiz', at: '2026-12-19T11:00:00.000Z' } }));
});

describe('the list', () => {
  it('lists what waits, says what the tab is, and asks for the waiting proposals first', async () => {
    render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={() => {}} />);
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
    render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} />);
    await screen.findAllByRole('button', { name: 'Encrypted tunnel C2' });
    fireEvent.click(screen.getByRole('button', { name: 'Judged' }));
    await waitFor(() => expect(api.listProposals).toHaveBeenLastCalledWith({ state: 'reviewed', check: 'all', limit: 25, offset: 0 }));
    fireEvent.click(screen.getByRole('button', { name: 'Passed the check' }));
    await waitFor(() => expect(api.listProposals).toHaveBeenLastCalledWith({ state: 'reviewed', check: 'accepted', limit: 25, offset: 0 }));
  });

  it('pages through a long list', async () => {
    api.listProposals.mockResolvedValue({ proposals: [summary()], total: 60 });
    render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} />);
    await screen.findByText('Page 1 of 3 (60 total)');
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(api.listProposals).toHaveBeenLastCalledWith({ state: 'waiting', check: 'all', limit: 25, offset: 25 }));
  });

  it('says what a proposal toward a lower verdict would make the run read', async () => {
    api.listProposals.mockResolvedValue({ proposals: [summary({ kind: 'weaker', stage: 0, weaker_to: 'unprotected', check: { status: 'accepted', from: 'detected', to: 'unprotected' }, toward_more_protection: false })], total: 1 });
    render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} />);
    expect((await screen.findAllByRole('row'))[1]).toHaveTextContent('it should read Unprotected');
  });

  it('says so when nothing waits, and when the list cannot be loaded', async () => {
    api.listProposals.mockResolvedValue({ proposals: [], total: 0 });
    const { unmount } = render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} />);
    await screen.findByText('No proposal waits for a judgment.');
    unmount();
    api.listProposals.mockRejectedValue(new Error('down'));
    render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} />);
    await screen.findByText('The proposals could not be loaded.');
  });

  it('shows who judged a proposal', async () => {
    api.listProposals.mockResolvedValue({ proposals: [summary({ review: { judgment: 'wrong', by: 'Ana Ruiz', at: '2026-12-19T11:00:00.000Z' } })], total: 1 });
    render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} />);
    expect((await screen.findAllByRole('row'))[1]).toHaveTextContent('Wrong · Ana Ruiz');
  });
});

describe('one proposal', () => {
  it('shows the verdict by rule, the proposal, the check, the reason, the stages and the evidence', async () => {
    render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} />);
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
    render(<ProposalsTab {...SERVER} counts={null} onChanged={onChanged} />);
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
    render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} />);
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
    render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} />);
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
    render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} />);
    await open();
    // A reviewer whose name could not be looked up is not shown by an id.
    expect(screen.getByTestId('proposal-judgment')).toHaveTextContent('Judged wrong by a reviewer');
    expect(screen.getByTestId('proposal-judgment')).toHaveTextContent('Audit mode only');
    expect(screen.getByLabelText('Note (optional)')).toHaveValue('');
    expect(screen.getByText(/replaces the one above, note included/)).toBeTruthy();
  });

  it('offers no judgment in a break-glass session, which the server would refuse', async () => {
    env.sessionKind = 'break_glass';
    render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} />);
    await open();
    expect(screen.queryByRole('button', { name: 'The proposal is right' })).toBeNull();
    expect(screen.queryByLabelText('Note (optional)')).toBeNull();
  });

  it('shows the server\'s reason when a judgment is refused, and records nothing', async () => {
    api.reviewProposal.mockRejectedValue({ response: { data: { error: 'This run has a later reading, made on newer evidence. Judge that one.' } } });
    const onChanged = vi.fn();
    render(<ProposalsTab {...SERVER} counts={null} onChanged={onChanged} />);
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'The proposal is wrong' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This run has a later reading');
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('offers no judgment to a user who may only read, on a reading the run has a later one for, or on an unreadable check', async () => {
    env.canJudge = false;
    const { unmount } = render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} />);
    await open();
    expect(screen.queryByRole('button', { name: 'The proposal is right' })).toBeNull();
    expect(env.asked).toContainEqual(['analytics:proposals:write']);
    unmount();

    env.canJudge = true;
    api.getProposal.mockResolvedValue(detail({ latest: false }));
    const second = render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} />);
    await open();
    expect(screen.getByText(/This run has a later reading/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'The proposal is right' })).toBeNull();
    second.unmount();

    api.getProposal.mockResolvedValue(detail({ check: { status: 'unknown' } }));
    render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} />);
    await open();
    expect(screen.getByText('A proposal whose check could not be read cannot be judged.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'The proposal is right' })).toBeNull();
  });

  it('says so when the proposal cannot be loaded, and closes', async () => {
    api.getProposal.mockRejectedValue(new Error('down'));
    render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Encrypted tunnel C2' }))[0]);
    await screen.findByText('The proposal could not be loaded.');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByTestId('proposal-detail')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Confirming a proposal. Unlike a judgment it changes what the run reads as,
// so it is offered only where the server says it can be, and says what it does.
// ---------------------------------------------------------------------------

const OVERRIDE = {
  id: 3, task_id: 'task-1', test: 'Encrypted tunnel C2', host: 'WS-014', kind: 'stopped_by_control', stage: 2,
  from: 'detected', to: 'prevented', reason: 'The indicator is set to block.',
  confirmed: { by: 'Ana Ruiz', at: '2026-12-19T11:05:00.000Z' }, revoked: null, effect: 'in_effect', snapshot: null,
};
const CAN = { ok: true, from: 'detected', to: 'prevented' } as const;
const REASON = 'The indicator is set to block and the alert names the stage.';
const confirmButton = () => screen.queryByRole('button', { name: 'Confirm: the run reads as Prevented' });
const write = (text: string) => fireEvent.change(screen.getByLabelText('Why you confirm it'), { target: { value: text } });

describe('confirming a proposal', () => {
  it('offers nothing where the server says nothing about confirming', async () => {
    render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={() => {}} confirming />);
    await open();
    expect(screen.queryByTestId('proposal-confirm')).toBeNull();
    expect(confirmButton()).toBeNull();
  });

  it('says what a confirmation changes, and takes one only with a written reason', async () => {
    api.getProposal.mockResolvedValue(detail({ confirm: CAN }));
    api.confirmProposal.mockResolvedValue(OVERRIDE);
    const onChanged = vi.fn();
    render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={onChanged} confirming counted />);
    await open();
    const section = screen.getByTestId('proposal-confirm');
    expect(section).toHaveTextContent('Confirming changes this run\'s verdict from Detected to Prevented, and the Defense Score can change with it.');
    expect(section).toHaveTextContent('It is recorded with your name and your reason, and can be revoked.');
    // The list's own note no longer says nothing here changes a verdict.
    expect(screen.getByText(PROPOSALS_NOTE_CONFIRMING)).toBeTruthy();
    expect(screen.queryByText(PROPOSALS_NOTE)).toBeNull();

    // The line beside the button follows what is written, and says nothing once it is enough.
    const field = screen.getByLabelText('Why you confirm it');
    const hint = () => document.getElementById(field.getAttribute('aria-describedby')!);
    expect(confirmButton()).toBeDisabled();
    expect(hint()).toHaveTextContent('Write at least 10 characters.');
    write('too short');
    expect(confirmButton()).toBeDisabled();
    expect(hint()).toHaveTextContent('1 more character needed.');
    // Spaces are not a reason.
    write('          ');
    expect(confirmButton()).toBeDisabled();
    expect(hint()).toHaveTextContent('Write at least 10 characters.');
    write(`  ${REASON}  `);
    expect(confirmButton()).toBeEnabled();
    expect(hint()).toHaveTextContent(/^$/);
    fireEvent.click(confirmButton()!);

    const done = await screen.findByTestId('proposal-confirmed');
    expect(api.confirmProposal).toHaveBeenCalledWith(7, REASON);
    expect(done).toHaveTextContent('Confirmed: the run reads as Prevented, where the rules alone gave Detected. In effect.');
    // The form that held the focus is gone: the result has it.
    await waitFor(() => expect(done).toHaveFocus());
    expect(onChanged).toHaveBeenCalled();
    // The form is gone: one confirmation, not two.
    expect(confirmButton()).toBeNull();
  });

  it('sends nothing for a short reason, however the form is submitted', async () => {
    api.getProposal.mockResolvedValue(detail({ confirm: CAN }));
    render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={() => {}} confirming />);
    await open();
    write('short');
    fireEvent.submit(screen.getByLabelText('Why you confirm it').closest('form')!);
    await act(async () => {});
    expect(api.confirmProposal).not.toHaveBeenCalled();
  });

  it('says so when the confirmation is recorded but not yet written on the run\'s results', async () => {
    api.getProposal.mockResolvedValue(detail({ confirm: CAN }));
    api.confirmProposal.mockResolvedValue({ ...OVERRIDE, effect: 'pending' });
    render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={() => {}} confirming />);
    await open();
    write(REASON);
    fireEvent.click(confirmButton()!);
    expect(await screen.findByTestId('proposal-confirmed')).toHaveTextContent('Confirmed, not yet written on the run\'s results.');
  });

  it('shows the server\'s refusal and keeps the form', async () => {
    api.getProposal.mockResolvedValue(detail({ confirm: CAN }));
    api.confirmProposal.mockRejectedValue({ response: { data: { error: 'The run\'s result no longer matches what the reading was given' } } });
    const onChanged = vi.fn();
    render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={onChanged} confirming counted />);
    await open();
    write(REASON);
    fireEvent.click(confirmButton()!);
    expect(await screen.findByRole('alert')).toHaveTextContent('The run\'s result no longer matches what the reading was given');
    expect(screen.queryByTestId('proposal-confirmed')).toBeNull();
    expect(confirmButton()).not.toBeNull();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('reads the proposal again after a refusal, and says what the server now says', async () => {
    // Another person confirmed first: the page's hint was what was wrong.
    api.getProposal.mockResolvedValueOnce(detail({ confirm: CAN }))
      .mockResolvedValue(detail({ confirm: { ok: false, why: 'This run already has a confirmed override. Revoke it first.' } }));
    api.confirmProposal.mockRejectedValue({ response: { data: { error: 'This run already has a confirmed override. Revoke it first.' } } });
    render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={() => {}} confirming />);
    await open();
    write(REASON);
    fireEvent.click(confirmButton()!);
    await waitFor(() => expect(confirmButton()).toBeNull());
    expect(api.getProposal).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('proposal-confirm')).toHaveTextContent('This proposal cannot be confirmed.');
  });

  it('keeps the confirmation on screen when reading the proposal again fails', async () => {
    api.getProposal.mockResolvedValueOnce(detail({ confirm: CAN })).mockRejectedValue(new Error('down'));
    api.confirmProposal.mockResolvedValue(OVERRIDE);
    render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={() => {}} confirming />);
    await open();
    write(REASON);
    fireEvent.click(confirmButton()!);
    await screen.findByTestId('proposal-confirmed');
    await waitFor(() => expect(api.getProposal).toHaveBeenCalledTimes(2));
    await act(async () => {});
    // The person must not be left wondering whether the verdict changed.
    expect(screen.queryByText('The proposal could not be loaded.')).toBeNull();
    expect(screen.getByTestId('proposal-confirmed')).toHaveTextContent('Confirmed: the run reads as Prevented');
    expect(screen.getByTestId('proposal-check')).toBeTruthy();
  });

  it('keeps a judgment saved while the proposal was being read again', async () => {
    const JUDGED = { judgment: 'right' as const, note: '', by: 'Ana Ruiz', at: '2026-12-19T11:00:00.000Z' };
    let late: (d: ProposalDetail) => void = () => {};
    api.getProposal.mockResolvedValueOnce(detail({ confirm: CAN }))
      .mockImplementationOnce(() => new Promise<ProposalDetail>((resolve) => { late = resolve; }));
    api.confirmProposal.mockRejectedValue({ response: { data: { error: 'The analytics store did not answer' } } });
    api.reviewProposal.mockResolvedValue(detail({ confirm: CAN, review: JUDGED }));
    render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={() => {}} confirming />);
    await open();
    write(REASON);
    fireEvent.click(confirmButton()!);
    await screen.findByRole('alert');
    // The re-read is on its way; a judgment is saved before it answers, with the answer of before the judgment.
    fireEvent.click(screen.getByRole('button', { name: 'The proposal is right' }));
    await screen.findByTestId('proposal-judgment');
    await act(async () => { late(detail({ confirm: CAN, review: null })); });
    expect(screen.getByTestId('proposal-judgment')).toHaveTextContent('Ana Ruiz');
    // And the refusal is still on screen: the re-read clears no error.
    expect(screen.getByRole('alert')).toHaveTextContent('The analytics store did not answer');
  });

  it('sends one request at a time: no judgment while confirming, no confirmation while judging', async () => {
    api.getProposal.mockResolvedValue(detail({ confirm: CAN }));
    api.confirmProposal.mockImplementation(() => new Promise(() => {}));
    const first = render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={() => {}} confirming />);
    await open();
    write(REASON);
    fireEvent.click(confirmButton()!);
    await waitFor(() => expect(screen.getByRole('button', { name: 'The proposal is right' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'The proposal is wrong' })).toBeDisabled();
    first.unmount();

    api.reviewProposal.mockImplementation(() => new Promise(() => {}));
    render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={() => {}} confirming />);
    await open();
    write(REASON);
    fireEvent.click(screen.getByRole('button', { name: 'The proposal is right' }));
    await waitFor(() => expect(confirmButton()).toBeDisabled());
    fireEvent.submit(screen.getByLabelText('Why you confirm it').closest('form')!);
    await act(async () => {});
    expect(api.confirmProposal).toHaveBeenCalledTimes(1);
  });

  it('says why a proposal cannot be confirmed, and offers no form', async () => {
    api.getProposal.mockResolvedValue(detail({ confirm: { ok: false, why: 'This run already has a confirmed override. Revoke it first.' } }));
    render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={() => {}} confirming />);
    await open();
    expect(screen.getByTestId('proposal-confirm')).toHaveTextContent('This proposal cannot be confirmed. This run already has a confirmed override. Revoke it first.');
    expect(screen.getByTestId('proposal-confirm').textContent).not.toContain('..');
    expect(confirmButton()).toBeNull();
  });

  it('offers no form to a user without the permission, or in a break-glass session', async () => {
    api.getProposal.mockResolvedValue(detail({ confirm: CAN }));
    env.canConfirm = false;
    const first = render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={() => {}} confirming />);
    await open();
    expect(confirmButton()).toBeNull();
    expect(screen.getByTestId('proposal-confirm')).toHaveTextContent('can be confirmed by a signed-in administrator or operator');
    expect(env.asked).toContainEqual(['analytics:proposals:confirm']);
    // The judgment is another permission, and is still offered.
    expect(screen.getByRole('button', { name: 'The proposal is right' })).toBeTruthy();
    first.unmount();

    env.canConfirm = true;
    env.sessionKind = 'break_glass';
    render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={() => {}} confirming />);
    await open();
    expect(confirmButton()).toBeNull();
  });

  it('keeps what it knows about confirming after a judgment', async () => {
    api.getProposal.mockResolvedValue(detail({ confirm: CAN }));
    render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={() => {}} confirming />);
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'The proposal is right' }));
    await screen.findByTestId('proposal-judgment');
    expect(confirmButton()).not.toBeNull();
  });
});

describe('the confirmed overrides beside the proposals', () => {
  it('are not drawn on a server that confirms nothing and has none on record', async () => {
    render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={() => {}} />);
    await screen.findAllByRole('button', { name: 'Encrypted tunnel C2' });
    expect(screen.queryByTestId('overrides-card')).toBeNull();
    expect(api.listOverrides).not.toHaveBeenCalled();
  });

  it('are drawn when one is on record, also with the proposals switched off', async () => {
    api.listOverrides.mockResolvedValue({ overrides: [OVERRIDE], total: 1 });
    render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} review={false} overrides={1} />);
    expect(await screen.findByTestId('overrides-card')).toHaveTextContent('Detected to Prevented');
    // No proposals list, and no request for one.
    expect(screen.queryByText(PROPOSALS_NOTE)).toBeNull();
    expect(api.listProposals).not.toHaveBeenCalled();
  });

  it('offer Revoke only to a signed-in user who may confirm', async () => {
    api.listOverrides.mockResolvedValue({ overrides: [OVERRIDE], total: 1 });
    api.getOverride.mockResolvedValue(OVERRIDE);
    const revoke = () => screen.queryByRole('button', { name: 'Revoke the override' });
    const openOverride = async () => {
      fireEvent.click(await within(await screen.findByTestId('overrides-card')).findByRole('button', { name: 'Encrypted tunnel C2' }));
      await screen.findByTestId('override-standing');
    };
    const first = render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} review={false} overrides={1} />);
    await openOverride();
    expect(revoke()).not.toBeNull();
    first.unmount();

    env.canConfirm = false;
    const second = render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} review={false} overrides={1} />);
    await openOverride();
    expect(revoke()).toBeNull();
    second.unmount();

    env.canConfirm = true;
    env.sessionKind = 'break_glass';
    render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} review={false} overrides={1} />);
    await openOverride();
    expect(revoke()).toBeNull();
  });

  it('say an override counts for nothing on a server whose release reads none', async () => {
    api.listOverrides.mockResolvedValue({ overrides: [OVERRIDE], total: 1 });
    render(<ProposalsTab {...SERVER} counts={null} onChanged={() => {}} review={false} overrides={1} />);
    const card = await screen.findByTestId('overrides-card');
    await within(card).findByRole('button', { name: 'Encrypted tunnel C2' });
    expect(card).toHaveTextContent('On record, not counted on this install');
    expect(card.textContent).not.toContain('In effect');
  });

  it('a revocation reaches the open proposal: its confirmation is history, and it is read again', async () => {
    const onChanged = vi.fn();
    api.getProposal.mockResolvedValueOnce(detail({ confirm: CAN }))
      .mockResolvedValueOnce(detail({ confirm: { ok: false, why: 'This run already has a confirmed override. Revoke it first.' } }))
      .mockResolvedValue(detail({ confirm: CAN }));
    api.confirmProposal.mockResolvedValue(OVERRIDE);
    api.listOverrides.mockResolvedValue({ overrides: [OVERRIDE], total: 1 });
    api.getOverride.mockResolvedValue(OVERRIDE);
    api.revokeOverride.mockResolvedValue({ ...OVERRIDE, revoked: { by: 'Luis Mora', at: '2026-12-20T09:00:00.000Z', reason: 'Another process.' }, effect: 'removed' });
    render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={onChanged} confirming counted />);
    await open();
    write(REASON);
    fireEvent.click(confirmButton()!);
    await screen.findByTestId('proposal-confirmed');

    // The override is revoked in the card below, with the proposal still open.
    fireEvent.click(await within(screen.getByTestId('overrides-card')).findByRole('button', { name: 'Encrypted tunnel C2' }));
    fireEvent.change(await screen.findByLabelText('Why the override is revoked'), { target: { value: 'The alert was about another process.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Revoke the override' }));
    await screen.findByTestId('override-revoked');

    // The proposal no longer says the run reads as Prevented, and can be confirmed again.
    await waitFor(() => expect(screen.queryByTestId('proposal-confirmed')).toBeNull());
    expect(api.getProposal).toHaveBeenCalledTimes(3);
    await waitFor(() => expect(confirmButton()).not.toBeNull());
  });

  it('are read again after a confirmation made in the tab', async () => {
    api.getProposal.mockResolvedValue(detail({ confirm: CAN }));
    api.confirmProposal.mockResolvedValue(OVERRIDE);
    render(<ProposalsTab {...SERVER} counts={COUNTS} onChanged={() => {}} confirming />);
    await open();
    await waitFor(() => expect(api.listOverrides).toHaveBeenCalledTimes(1));
    write(REASON);
    fireEvent.click(confirmButton()!);
    await screen.findByTestId('proposal-confirmed');
    await waitFor(() => expect(api.listOverrides).toHaveBeenCalledTimes(2));
  });
});
