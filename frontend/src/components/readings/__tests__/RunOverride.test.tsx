import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ManualOptions, OverrideSummary } from '@/services/api/runReadings';

// A run's override where its verdict is shown, and the form that changes a
// verdict by hand: when each is offered, what the form sends, and what it says.

const api = vi.hoisted(() => ({
  getRunOverride: vi.fn(),
  getOverrideOptions: vi.fn(),
  changeVerdict: vi.fn(),
  revokeOverride: vi.fn(),
}));
vi.mock('@/services/api/runReadings', () => ({ runReadingsApi: api }));
const env = vi.hoisted(() => ({
  served: true,
  manual: true,
  denied: [] as string[],
  sessionKind: 'user' as 'user' | 'break_glass',
}));
vi.mock('@/hooks/useCapabilities', () => ({ useCapabilities: () => ({ runReadings: env.served, manualOverrides: env.manual }) }));
vi.mock('@/hooks/useAppRole', () => ({
  useHasPermission: (...permissions: string[]) => permissions.every((p) => !env.denied.includes(p)),
}));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  useCurrentUser: () => ({ sessionKind: env.sessionKind }),
}));

const { RunOverride } = await import('../RunOverride');

const REASON = 'The indicator blocks the tunnel; the timeline shows the block.';
const EVIDENCE = { 'task-1::S1': ['defender_detected'], 'task-1::S2': ['defender_detected'] };
const OPTIONS: ManualOptions = {
  from: 'detected',
  reason: 'An alert named the run.',
  stages: [
    { number: 1, control_id: 'S1', exit_code: 101, report: 'ran' },
    { number: 2, control_id: 'S2', exit_code: 999, report: 'did_not_complete' },
  ],
  targets: [{ to: 'prevented', kind: 'stopped_by_control', stage: 2 }, { to: 'unprotected', kind: 'weaker', stage: 0 }],
  evidence: EVIDENCE,
};
const override = (over: Partial<OverrideSummary> = {}): OverrideSummary => ({
  id: 4, source: 'manual', task_id: 'task-1', test: 'Tunnel', host: 'WS-014', kind: 'stopped_by_control', stage: 2,
  from: 'detected', to: 'prevented', reason: REASON, confirmed: { by: 'Ana Ruiz', at: '2026-12-21T10:32:00.000Z' }, revoked: null, effect: 'in_effect',
  ...over,
});
const write = (text: string) => fireEvent.change(screen.getByLabelText(/Why the verdict is changed|Why the override is revoked/), { target: { value: text } });

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.getRunOverride.mockResolvedValue({ override: null, counted: true });
  api.getOverrideOptions.mockResolvedValue(OPTIONS);
  Object.assign(env, { served: true, manual: true, denied: [], sessionKind: 'user' });
});

describe('when it is offered', () => {
  it('offers the change on a run with no override, on an install that allows it', async () => {
    render(<RunOverride taskId="task-1" />);
    expect(await screen.findByTestId('run-override-open')).toHaveTextContent('Change verdict');
    expect(api.getRunOverride).toHaveBeenCalledWith('task-1');
  });

  it('shows nothing where nothing can be done: the install has it off, no permission, a break-glass session, no run', async () => {
    env.manual = false;
    const off = render(<RunOverride taskId="task-1" />);
    await waitFor(() => expect(api.getRunOverride).toHaveBeenCalled());
    expect(off.container).toBeEmptyDOMElement();
    off.unmount();

    env.manual = true;
    env.denied = ['analytics:verdicts:override'];
    const denied = render(<RunOverride taskId="task-1" />);
    await waitFor(() => expect(api.getRunOverride).toHaveBeenCalledTimes(2));
    expect(denied.container).toBeEmptyDOMElement();
    denied.unmount();

    env.denied = [];
    env.sessionKind = 'break_glass';
    const glass = render(<RunOverride taskId="task-1" />);
    await waitFor(() => expect(api.getRunOverride).toHaveBeenCalledTimes(3));
    expect(glass.container).toBeEmptyDOMElement();
    glass.unmount();

    env.sessionKind = 'user';
    expect(render(<RunOverride taskId={null} />).container).toBeEmptyDOMElement();
    // A user who may not read overrides asks nothing.
    env.denied = ['analytics:proposals:read'];
    render(<RunOverride taskId="task-2" />);
    expect(api.getRunOverride).toHaveBeenCalledTimes(3);
  });

  it('shows the run\'s override, by hand or from a reading, also on an install with changing by hand off', async () => {
    env.manual = false;
    api.getRunOverride.mockResolvedValue({ override: override(), counted: true });
    const { unmount } = render(<RunOverride taskId="task-1" />);
    const line = await screen.findByTestId('run-override-line');
    expect(line).toHaveTextContent('Verdict Prevented, confirmed by a person: set by Ana Ruiz by hand on');
    expect(line).toHaveTextContent(REASON);
    expect(screen.queryByTestId('run-override-open')).toBeNull();
    unmount();

    api.getRunOverride.mockResolvedValue({ override: override({ source: 'reading', effect: 'pending' }), counted: true });
    render(<RunOverride taskId="task-1" />);
    expect(await screen.findByTestId('run-override-line')).toHaveTextContent(/confirmed by Ana Ruiz from the run's reading on .* · Confirmed, not yet written on the run's results/);
  });

  it('never calls an override the run\'s verdict on an install whose rules read none', async () => {
    env.manual = false;
    api.getRunOverride.mockResolvedValue({ override: override(), counted: false });
    render(<RunOverride taskId="task-1" />);
    const line = await screen.findByTestId('run-override-line');
    expect(line).toHaveTextContent('Override to Prevented, on record: set by Ana Ruiz by hand on');
    expect(line).toHaveTextContent('On record, not counted on this install');
    expect(line.textContent).not.toContain('Verdict Prevented');
  });

  it('calls only an override in effect the run\'s verdict: a pending or stale one is on record', async () => {
    api.getRunOverride.mockResolvedValue({ override: override({ effect: 'stale' }), counted: true });
    const { unmount } = render(<RunOverride taskId="task-1" />);
    const stale = await screen.findByTestId('run-override-line');
    expect(stale).toHaveTextContent('Override to Prevented, on record: set by Ana Ruiz by hand on');
    expect(stale).toHaveTextContent('Not in effect');
    expect(stale.textContent).not.toContain('Verdict Prevented');
    unmount();
    api.getRunOverride.mockResolvedValue({ override: override({ effect: 'pending' }), counted: true });
    render(<RunOverride taskId="task-1" />);
    expect(await screen.findByTestId('run-override-line')).toHaveTextContent(/^Override to Prevented, on record:/);
  });
});

describe('the form', () => {
  it('shows what the rules give, offers only the changes the server proved, says what one does, and sends what it showed', async () => {
    const onChanged = vi.fn();
    api.changeVerdict.mockResolvedValue(override());
    render(<RunOverride taskId="task-1" onChanged={onChanged} listNote="The list shows the new verdict when it is read again." />);
    fireEvent.click(await screen.findByTestId('run-override-open'));
    const form = await screen.findByTestId('run-override-form');
    expect(form).toHaveTextContent('The rules give: Detected. An alert named the run.');
    const choices = within(form).getAllByRole('radio');
    expect(choices.map((c) => c.closest('label')?.textContent)).toEqual([
      'Prevented: a security control stopped stage 2',
      'Unprotected: the EDR alerts matched to this run are not evidence of it',
    ]);
    // Nothing to send before a choice.
    expect(screen.queryByRole('button', { name: 'Change verdict' })).toBeNull();

    fireEvent.click(choices[1]);
    expect(screen.getByTestId('run-override-does')).toHaveTextContent(/from Detected to Unprotected.*sets the EDR alerts matched to this run aside.*when you opened this.*can be revoked/);
    fireEvent.click(choices[0]);
    expect(screen.getByTestId('run-override-does')).toHaveTextContent('This changes the run\'s verdict from Detected to Prevented, and the Defense Score can change with it. It is recorded with your name and your reason, marked as confirmed by a person, and can be revoked.');

    const button = screen.getByRole('button', { name: 'Change verdict' });
    write('short');
    expect(button).toBeDisabled();
    write(`  ${REASON}  `);
    fireEvent.click(button);
    await waitFor(() => expect(api.changeVerdict).toHaveBeenCalledWith('task-1', { from: 'detected', to: 'prevented', stage: 2, evidence: EVIDENCE, reason: REASON }));
    expect(await screen.findByRole('status')).toHaveTextContent('Changed: the run reads as Prevented. The list shows the new verdict when it is read again.');
    expect(onChanged).toHaveBeenCalledTimes(1);
    // The run's override is read again, for its line.
    await waitFor(() => expect(api.getRunOverride).toHaveBeenCalledTimes(2));
  });

  it('says why when the rules allow no change', async () => {
    api.getOverrideOptions.mockResolvedValue({ ...OPTIONS, from: 'protected', targets: [], why: 'No change the rules allow is possible for this run' });
    render(<RunOverride taskId="task-1" />);
    fireEvent.click(await screen.findByTestId('run-override-open'));
    expect(await screen.findByTestId('run-override-form')).toHaveTextContent('No change the rules allow is possible for this run');
    expect(screen.queryAllByRole('radio')).toEqual([]);
  });

  it('shows the server\'s refusal and reads what the run allows again', async () => {
    api.changeVerdict.mockRejectedValue({ response: { data: { error: 'The EDRs reported something new on this run since you opened it. Open it again to see it.' } } });
    render(<RunOverride taskId="task-1" />);
    fireEvent.click(await screen.findByTestId('run-override-open'));
    fireEvent.click((await screen.findAllByRole('radio'))[0]);
    write(REASON);
    fireEvent.click(screen.getByRole('button', { name: 'Change verdict' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The EDRs reported something new on this run since you opened it. Open it again to see it.');
    await waitFor(() => expect(api.getOverrideOptions).toHaveBeenCalledTimes(2));
  });
});

describe('an answer for a run no longer shown', () => {
  it('drops a change that lands after the panel moved to another run', async () => {
    let answer!: (value: unknown) => void;
    api.changeVerdict.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const onChanged = vi.fn();
    const { rerender } = render(<RunOverride taskId="task-1" onChanged={onChanged} />);
    fireEvent.click(await screen.findByTestId('run-override-open'));
    fireEvent.click((await screen.findAllByRole('radio'))[0]);
    write(REASON);
    fireEvent.click(screen.getByRole('button', { name: 'Change verdict' }));
    await waitFor(() => expect(api.changeVerdict).toHaveBeenCalled());
    rerender(<RunOverride taskId="task-2" onChanged={onChanged} />);
    await screen.findByTestId('run-override-open');
    answer(override());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onChanged).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it.each(['answers', 'fails'])('a revocation that %s after the panel moved leaves the next run\'s form usable', async (how) => {
    let settle!: () => void;
    api.revokeOverride.mockReturnValueOnce(new Promise((resolve, reject) => {
      settle = () => (how === 'fails' ? reject(new Error('gone')) : resolve({ ...override(), snapshot: null }));
    })).mockResolvedValue({ ...override(), snapshot: null });
    api.getRunOverride.mockResolvedValue({ override: override(), counted: true });
    const revokeWith = async (reason: string) => {
      fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
      write(reason);
      fireEvent.click(screen.getByRole('button', { name: 'Revoke the override' }));
    };
    const { rerender } = render(<RunOverride taskId="task-1" />);
    await revokeWith('The block was on another stage.');
    await waitFor(() => expect(api.revokeOverride).toHaveBeenCalledTimes(1));
    rerender(<RunOverride taskId="task-2" />);
    settle();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await revokeWith('This one does not hold either.');
    await waitFor(() => expect(api.revokeOverride).toHaveBeenCalledTimes(2));
  });

  it('drops a revocation that lands after the panel moved to another run', async () => {
    let answer!: (value: unknown) => void;
    api.revokeOverride.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    api.getRunOverride.mockImplementation(async (id: string) => ({ override: id === 'task-1' ? override() : null, counted: true }));
    const onChanged = vi.fn();
    const { rerender } = render(<RunOverride taskId="task-1" onChanged={onChanged} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    write('The block was on another stage.');
    fireEvent.click(screen.getByRole('button', { name: 'Revoke the override' }));
    await waitFor(() => expect(api.revokeOverride).toHaveBeenCalled());
    rerender(<RunOverride taskId="task-2" onChanged={onChanged} />);
    await screen.findByTestId('run-override-open');
    answer({ ...override(), revoked: { by: 'Ana Ruiz', at: '2026-12-21T11:00:00.000Z', reason: 'x' }, snapshot: null });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onChanged).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('revoking', () => {
  it('revokes with a written reason, says so, and offers the change again', async () => {
    const onChanged = vi.fn();
    api.getRunOverride.mockResolvedValueOnce({ override: override(), counted: true }).mockResolvedValue({ override: null, counted: true });
    api.revokeOverride.mockResolvedValue({ ...override(), revoked: { by: 'Ana Ruiz', at: '2026-12-21T11:00:00.000Z', reason: 'x' }, snapshot: null });
    render(<RunOverride taskId="task-1" onChanged={onChanged} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    write('The block was on another stage.');
    fireEvent.click(screen.getByRole('button', { name: 'Revoke the override' }));
    await waitFor(() => expect(api.revokeOverride).toHaveBeenCalledWith(4, 'The block was on another stage.'));
    expect(await screen.findByRole('status')).toHaveTextContent('Revoked: the run reads as the rules give it again.');
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('run-override-open')).toBeInTheDocument();
  });

  it('offers no revocation without the permission, or in a break-glass session', async () => {
    api.getRunOverride.mockResolvedValue({ override: override(), counted: true });
    env.denied = ['analytics:proposals:confirm'];
    const { unmount } = render(<RunOverride taskId="task-1" />);
    await screen.findByTestId('run-override-line');
    expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull();
    unmount();
    env.denied = [];
    env.sessionKind = 'break_glass';
    render(<RunOverride taskId="task-1" />);
    await screen.findByTestId('run-override-line');
    expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull();
  });
});
