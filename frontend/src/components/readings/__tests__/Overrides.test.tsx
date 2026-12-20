import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { OverrideDetail, OverrideSummary } from '@/services/api/runReadings';

// The confirmed overrides: which runs read differently from what the rules
// give because a person confirmed a proposal, and the way to revoke one.

const api = vi.hoisted(() => ({ listOverrides: vi.fn(), getOverride: vi.fn(), revokeOverride: vi.fn() }));
vi.mock('@/services/api/runReadings', () => ({ runReadingsApi: api }));
// The reading card's module brings its own hook; only a pure helper is used here.
vi.mock('@/components/readings/useRunReading', () => ({ useRunReading: () => ({ state: 'none' }) }));

const { OverridesCard } = await import('../Overrides');
const { OVERRIDES_NOTE } = await import('../proposalWords');

const row = (over: Partial<OverrideSummary> = {}): OverrideSummary => ({
  id: 3, task_id: 'task-1', test: 'Encrypted tunnel C2', host: 'WS-014', kind: 'stopped_by_control', stage: 2,
  from: 'detected', to: 'prevented', reason: 'The indicator is set to block and the alert names the stage.',
  confirmed: { by: 'Ana Ruiz', at: '2026-12-19T11:05:00.000Z' }, revoked: null, effect: 'in_effect',
  ...over,
});
const one = (over: Partial<OverrideDetail> = {}): OverrideDetail => ({
  ...row(),
  snapshot: {
    read_at: '2026-12-19T10:32:00.000Z', model: 'claude-opus-5-5', rule_reason: 'An alert named the run.',
    stages: [{ number: 1, exit_code: 101, report: 'ran' }, { number: 2, exit_code: 999, report: 'did_not_complete' }],
    proposal: { kind: 'stopped_by_control', stage: 2, weaker_to: 'not_applicable', reason: 'The alert is inside the run and names the stage.' },
    explanation: 'Stage 2 lost its connection and Defender raised an alert.',
    evidence: [{ id: 'E4', kind: 'alert', title: 'Defender alert: custom network indicator', text: 'action: none', in_run: true }],
  },
  ...over,
});
const REVOKED = { by: 'Luis Mora', at: '2026-12-20T09:00:00.000Z', reason: 'The alert was about another process on the host.' };
const WHY = 'The alert was about another process on the host.';
const open = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Encrypted tunnel C2' }));
  return screen.findByTestId('override-standing');
};
const revokeButton = () => screen.queryByRole('button', { name: 'Revoke the override' });

beforeEach(() => {
  vi.clearAllMocks();
  api.listOverrides.mockResolvedValue({ overrides: [row()], total: 1 });
  api.getOverride.mockResolvedValue(one());
  api.revokeOverride.mockResolvedValue(one({ revoked: REVOKED, effect: 'removed' }));
});

describe('the list', () => {
  it('lists the overrides that were not revoked first, and says what an override is', async () => {
    render(<OverridesCard canRevoke reloadKey={0} onChanged={() => {}} />);
    const card = await screen.findByTestId('overrides-card');
    await screen.findByRole('button', { name: 'Encrypted tunnel C2' });
    expect(api.listOverrides).toHaveBeenCalledWith({ state: 'active', limit: 25, offset: 0 });
    expect(card).toHaveTextContent(OVERRIDES_NOTE);
    const cells = within(card).getAllByRole('cell').map((c) => c.textContent);
    expect(cells.slice(1, 3)).toEqual(['WS-014', 'Detected to Prevented']);
    expect(cells[3]).toContain('Ana Ruiz');
    expect(cells[4]).toBe('In effect');
  });

  it('says where each override stands, in words', async () => {
    api.listOverrides.mockResolvedValue({
      overrides: [row({ id: 1, effect: 'stale' }), row({ id: 2, effect: 'pending' }), row({ id: 4, effect: 'removing', revoked: REVOKED }), row({ id: 5, effect: 'removed', revoked: REVOKED })],
      total: 4,
    });
    render(<OverridesCard canRevoke reloadKey={0} onChanged={() => {}} />);
    const card = await screen.findByTestId('overrides-card');
    await screen.findAllByRole('button', { name: 'Encrypted tunnel C2' });
    expect(card).toHaveTextContent('Not in effect: the run\'s result changed after it was confirmed');
    expect(card).toHaveTextContent('Confirmed, not yet written on the run\'s results');
    expect(card).toHaveTextContent('Revoked, still being taken off the run\'s results');
  });

  it('asks for the revoked ones, and for all', async () => {
    render(<OverridesCard canRevoke reloadKey={0} onChanged={() => {}} />);
    await screen.findByRole('button', { name: 'Encrypted tunnel C2' });
    fireEvent.click(screen.getByRole('button', { name: 'Revoked' }));
    await waitFor(() => expect(api.listOverrides).toHaveBeenLastCalledWith({ state: 'revoked', limit: 25, offset: 0 }));
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    await waitFor(() => expect(api.listOverrides).toHaveBeenLastCalledWith({ state: 'all', limit: 25, offset: 0 }));
  });

  it('says so when there is none, and when the list cannot be read', async () => {
    api.listOverrides.mockResolvedValue({ overrides: [], total: 0 });
    const first = render(<OverridesCard canRevoke reloadKey={0} onChanged={() => {}} />);
    expect(await screen.findByText('No override is on record that was not revoked.')).toBeTruthy();
    first.unmount();
    api.listOverrides.mockRejectedValue(new Error('down'));
    render(<OverridesCard canRevoke reloadKey={0} onChanged={() => {}} />);
    expect(await screen.findByText('The overrides could not be loaded.')).toBeTruthy();
  });

  it('reads the list again when a proposal was confirmed outside it', async () => {
    const { rerender } = render(<OverridesCard canRevoke reloadKey={0} onChanged={() => {}} />);
    await waitFor(() => expect(api.listOverrides).toHaveBeenCalledTimes(1));
    rerender(<OverridesCard canRevoke reloadKey={1} onChanged={() => {}} />);
    await waitFor(() => expect(api.listOverrides).toHaveBeenCalledTimes(2));
  });
});

describe('one override', () => {
  it('shows who confirmed, why, what changes, and what the person was shown', async () => {
    render(<OverridesCard canRevoke reloadKey={0} onChanged={() => {}} />);
    expect(await open()).toHaveTextContent('In effect');
    const detail = screen.getByTestId('override-detail');
    expect(api.getOverride).toHaveBeenCalledWith(3);
    expect(detail).toHaveTextContent('A security control stopped stage 2');
    expect(detail).toHaveTextContent('The run reads as Prevented, where the rules alone gave Detected.');
    expect(detail).toHaveTextContent('Confirmed by Ana Ruiz');
    expect(detail).toHaveTextContent('The indicator is set to block and the alert names the stage.');
    expect(detail).toHaveTextContent('reading written by a model · claude-opus-5-5');
    expect(detail).toHaveTextContent('Stage 2: exit 999 (did not complete)');
    // The cited alert, with the fact decided in code beside it.
    expect(within(detail).getByRole('list', { name: 'Cited evidence' })).toHaveTextContent('Defender alert: custom network indicator · inside the run');
  });

  it('says so when the stored copy of what was shown cannot be read', async () => {
    api.getOverride.mockResolvedValue(one({ snapshot: null }));
    render(<OverridesCard canRevoke reloadKey={0} onChanged={() => {}} />);
    await open();
    expect(screen.getByTestId('override-detail')).toHaveTextContent('What the person was shown when confirming cannot be read back.');
    // It can still be revoked.
    expect(revokeButton()).not.toBeNull();
  });

  it('revokes with a written reason, says what that does, and reads the list again', async () => {
    const onChanged = vi.fn();
    render(<OverridesCard canRevoke reloadKey={0} onChanged={onChanged} />);
    await open();
    expect(screen.getByTestId('override-detail')).toHaveTextContent('Revoking takes the override out of effect: the run reads as the rules give it again');
    expect(revokeButton()).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Why the override is revoked'), { target: { value: `  ${WHY} ` } });
    fireEvent.click(revokeButton()!);

    expect(await screen.findByTestId('override-revoked')).toHaveTextContent('Revoked by Luis Mora');
    expect(api.revokeOverride).toHaveBeenCalledWith(3, WHY);
    expect(screen.getByTestId('override-standing')).toHaveTextContent('Revoked');
    expect(revokeButton()).toBeNull();
    expect(onChanged).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(api.listOverrides).toHaveBeenCalledTimes(2));
  });

  it('shows the server\'s refusal and keeps the form', async () => {
    api.revokeOverride.mockRejectedValue({ response: { data: { error: 'This override was already revoked' } } });
    const onChanged = vi.fn();
    render(<OverridesCard canRevoke reloadKey={0} onChanged={onChanged} />);
    await open();
    fireEvent.change(screen.getByLabelText('Why the override is revoked'), { target: { value: WHY } });
    fireEvent.click(revokeButton()!);
    expect(await screen.findByRole('alert')).toHaveTextContent('This override was already revoked');
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('offers no revocation to a user who may not, or for one already revoked', async () => {
    const first = render(<OverridesCard canRevoke={false} reloadKey={0} onChanged={() => {}} />);
    await open();
    expect(revokeButton()).toBeNull();
    first.unmount();

    api.getOverride.mockResolvedValue(one({ revoked: REVOKED, effect: 'removed' }));
    render(<OverridesCard canRevoke reloadKey={0} onChanged={() => {}} />);
    await open();
    expect(revokeButton()).toBeNull();
    expect(screen.getByTestId('override-revoked')).toHaveTextContent(WHY);
  });

  it('says so when it cannot be loaded', async () => {
    api.getOverride.mockRejectedValue(new Error('down'));
    render(<OverridesCard canRevoke reloadKey={0} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Encrypted tunnel C2' }));
    expect(await screen.findByText('The override could not be loaded.')).toBeTruthy();
  });
});
