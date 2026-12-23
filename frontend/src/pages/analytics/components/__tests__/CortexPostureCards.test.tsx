import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { COUNTS, local, NO_GAPS, NOT_READ, postureStatus, PROTECTION, READ_AT } from './cortexPostureFixtures';

const api = { getEndpointHealth: vi.fn(), getProfiles: vi.fn(), getExclusionGaps: vi.fn() };
vi.mock('@/services/api/cortexAnalytics', () => ({
  cortexAnalyticsApi: {
    getEndpointHealth: (...a: unknown[]) => api.getEndpointHealth(...a),
    getProfiles: (...a: unknown[]) => api.getProfiles(...a),
    getExclusionGaps: (...a: unknown[]) => api.getExclusionGaps(...a),
  },
}));

const { CortexProtectionCard, CortexEndpointHealthCard, CortexProfilesTable, CortexExclusionGapCard } = await import('../CortexPostureCards');

const WINDOW = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-22T00:00:00.000Z' };
const REFUSED = { state: 'refused' as const, count: null };
const FAILED = { state: 'error' as const, count: null, error: 'HTTP 500' };
const MISSING = { state: 'not_available' as const, count: null };

beforeEach(() => {
  vi.clearAllMocks();
  api.getEndpointHealth.mockResolvedValue({ latest: { timestamp: READ_AT, counts: COUNTS }, trend: [] });
  api.getProfiles.mockResolvedValue({
    state: 'ok',
    items: [{ profile_id: 'p1', name: 'Windows default', platform: 'windows', is_default: true, usage_count: 4, modified_at: READ_AT }],
  });
  api.getExclusionGaps.mockResolvedValue(NO_GAPS);
});

describe('CortexProtectionCard', () => {
  const show = (props: Partial<Parameters<typeof CortexProtectionCard>[0]> = {}) =>
    render(<CortexProtectionCard data={PROTECTION} loading={false} failed={false} status={postureStatus()} {...props} />);

  it("shows the four checks as passed of evaluated, and says whose score it is", () => {
    show();
    expect(screen.getByText(/calculated by Achilles, not by Palo Alto Networks/)).toBeInTheDocument();
    expect(screen.getByText('7 of 8')).toBeInTheDocument();
    expect(screen.getByText('6 of 8')).toBeInTheDocument();
    expect(screen.getByText('3 of 4')).toBeInTheDocument();
    expect(screen.getByText(`Read ${local(READ_AT)}.`)).toBeInTheDocument();
  });

  it('says that no endpoint reports a check, never 0 of 0', () => {
    show();
    const check = screen.getByText('Prevention policy assigned').closest('div')!.parentElement!;
    expect(within(check).getByText('Not reported')).toBeInTheDocument();
    expect(screen.queryByText('0 of 0')).toBeNull();
  });

  it('says how many endpoints the score leaves out', () => {
    show();
    expect(screen.getByText('1 of 9 endpoints reports nothing the checks can use and is not scored.')).toBeInTheDocument();
  });

  it('is silent about that when every endpoint is scored', () => {
    show({ data: { ...PROTECTION, total: 8 } });
    expect(screen.queryByText(/not scored/)).toBeNull();
  });

  it("shows Cortex's own error for a refusal", () => {
    show({ status: postureStatus({ endpoints: { ...REFUSED, error: 'Cortex XDR failed: HTTP 403. The tenant may also have this feature switched off.' } }) });
    expect(screen.getByText(/^Refused/)).toHaveTextContent(
      `Refused (${local(READ_AT)}): Cortex XDR failed: HTTP 403. The tenant may also have this feature switched off. Shown is`);
    expect(screen.queryByText(/the key's role can't read it/)).toBeNull();
  });

  it('says so when Cortex lists no endpoints', () => {
    show({ data: { ...PROTECTION, score: null, protected: 0, scored: 0, total: 0 } });
    expect(screen.getByText('Cortex XDR lists no endpoints, so there is nothing to score.')).toBeInTheDocument();
    expect(screen.queryByText('7 of 8')).toBeNull();
  });

  it('says so when no endpoint could be scored', () => {
    show({ data: { ...PROTECTION, score: null, protected: 0, scored: 0, total: 4 } });
    expect(screen.getByText('None of the 4 endpoints reports a value that the checks can use, so there is no score.')).toBeInTheDocument();
  });

  it('says that the read was refused, and from when the shown score is', () => {
    show({ status: postureStatus({ endpoints: { ...REFUSED, at: '2026-12-21T06:00:00.000Z' } }) });
    expect(screen.getByText(new RegExp("Refused: the key's role can't read it"))).toHaveTextContent(local('2026-12-21T06:00:00.000Z'));
    expect(screen.getByText(/Shown is the last good read/)).toHaveTextContent(local(READ_AT));
  });

  it.each([
    ['not read yet', NOT_READ, /Not read yet/],
    ['not available', postureStatus({ endpoints: MISSING }), /Not available in this Cortex XDR tenant/],
    ['failed', postureStatus({ endpoints: FAILED }), /The last read failed .*HTTP 500/],
  ])('%s: says it in words without a score', (_n, status, text) => {
    show({ data: null, status });
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByText(/Shown is the last good read/)).toBeNull();
    expect(screen.queryByText(/ of /)).toBeNull();
  });

  it('claims nothing about the read while its status is on the way', () => {
    show({ status: null });
    expect(screen.getByText('7 of 8')).toBeInTheDocument();
    expect(screen.getByText('Checking how the last read went…')).toBeInTheDocument();
  });

  it('a good read of which nothing is stored is not shown as an empty card', () => {
    show({ data: null });
    expect(screen.getByText(`Read ${local(READ_AT)}, but nothing of it is stored.`)).toBeInTheDocument();
  });

  it('says that the status itself could not be loaded', () => {
    show({ data: null, status: 'failed' });
    expect(screen.getByText(/Could not load how the last read went/)).toBeInTheDocument();
  });
});

describe('CortexEndpointHealthCard', () => {
  it('shows the counts, and "not reported" for a field no endpoint has', async () => {
    render(<CortexEndpointHealthCard refreshKey={0} status={postureStatus()} />);
    const counts = await screen.findByRole('group', { name: 'Endpoint health counts' });
    expect(within(counts).getByText('Content outdated').parentElement).toHaveTextContent('not reported');
    expect(within(counts).getByText('Endpoints').parentElement).toHaveTextContent('9');
    expect(within(counts).getByText('Unprotected').parentElement).toHaveTextContent('0');
  });

  it('zero endpoints read in words', async () => {
    api.getEndpointHealth.mockResolvedValue({ latest: { timestamp: READ_AT, counts: { ...COUNTS, total: 0 } }, trend: [] });
    render(<CortexEndpointHealthCard refreshKey={0} status={postureStatus()} />);
    expect(await screen.findByText('Cortex XDR lists no endpoints.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Endpoint health counts')).toBeNull();
  });

  it('not available: words, no counts', async () => {
    api.getEndpointHealth.mockResolvedValue({ latest: null, trend: [] });
    render(<CortexEndpointHealthCard refreshKey={0} status={postureStatus({ endpoints: MISSING })} />);
    expect(await screen.findByText(/Not available in this Cortex XDR tenant/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Endpoint health counts')).toBeNull();
  });

  it('says when its own request failed', async () => {
    api.getEndpointHealth.mockRejectedValue(new Error('502'));
    render(<CortexEndpointHealthCard refreshKey={0} status={postureStatus()} />);
    expect(await screen.findByText('Could not load endpoint health.')).toBeInTheDocument();
  });
});

describe('CortexProfilesTable', () => {
  it('lists the profiles with the time of the read', async () => {
    render(<CortexProfilesTable refreshKey={0} status={postureStatus()} />);
    expect(await screen.findByText('Windows default')).toBeInTheDocument();
    expect(screen.getByText(`Read ${local(READ_AT)}.`)).toBeInTheDocument();
  });

  it('an empty list that was read well says that there is none', async () => {
    api.getProfiles.mockResolvedValue({ state: 'ok', items: [] });
    render(<CortexProfilesTable refreshKey={0} status={postureStatus()} />);
    expect(await screen.findByText('Cortex XDR lists no prevention profiles.')).toBeInTheDocument();
  });

  it.each([
    ['not_available', undefined, /Not available in this Cortex XDR tenant/],
    ['refused', undefined, /Refused: the key's role can't read it/],
    ['error', 'HTTP 500', /The last read failed.*HTTP 500/],
    ['not_read', undefined, /Not read yet/],
  ])('%s with nothing stored never reads as "none"', async (state, error, text) => {
    api.getProfiles.mockResolvedValue({ state, error, items: [] });
    render(<CortexProfilesTable refreshKey={0} status="failed" />);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByText('Cortex XDR lists no prevention profiles.')).toBeNull();
  });

  it('keeps the list of the last good read under a refused one, and says so', async () => {
    const { items } = await api.getProfiles();
    api.getProfiles.mockResolvedValue({ state: 'refused', items });
    render(<CortexProfilesTable refreshKey={0} status={postureStatus({ profiles: REFUSED })} />);
    expect(await screen.findByText('Windows default')).toBeInTheDocument();
    expect(screen.getByText(/Shown is the last good read/)).toBeInTheDocument();
  });
});

describe('CortexExclusionGapCard', () => {
  const show = (status: Parameters<typeof CortexExclusionGapCard>[0]['status'] = postureStatus()) =>
    render(<CortexExclusionGapCard window={WINDOW} windowLabel="last 30 days" refreshKey={0} status={status} />);
  const rule = {
    kind: 'folder_exclusion', source: 'prevention_rule', name: 'Allow lab', value: 'C:\\F0\\*', scope: 'global', narrowed_by: [], detail: 'This rule covers the folder.',
  };

  it('lists findings before the missed tests, and marks those that are not certain', async () => {
    api.getExclusionGaps.mockResolvedValue({
      critical: [
        rule,
        { ...rule, name: 'Narrow', narrowed_by: ['hash'], detail: 'Has further conditions (hash).' },
        { ...rule, name: 'Old exception', source: 'legacy_exception', value: null, detail: 'That is a mention only.' },
      ],
      gaps: [{ testUuid: 'aaaaaaaa-1111-4222-8333-444444444444', hostname: 'HOST-01', path: 'C:\\F0\\x.exe', rule: 'Allow lab', lastRunAt: READ_AT }],
      notes: [],
    });
    show();
    const finding = await screen.findByText('This rule covers the folder.');
    const gap = screen.getByText('HOST-01');
    expect(finding.compareDocumentPosition(gap) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByText('Check')).toHaveLength(2);
    expect(screen.getAllByText('Critical')).toHaveLength(1);
    expect(within(screen.getByRole('list', { name: 'Rules and exceptions found' })).getAllByRole('listitem')).toHaveLength(3);
  });

  it.each([[[], true], [['hash'], false]])('with a finding narrowed by %j, "no missed test" is said: %s', async (narrowed_by, said) => {
    api.getExclusionGaps.mockResolvedValue({ ...NO_GAPS, critical: [{ ...rule, narrowed_by }] });
    show();
    await screen.findByText('This rule covers the folder.');
    expect(screen.queryByText(/No missed test in this range/) !== null).toBe(said);
  });

  it('when every part was read well, an empty list says what was looked for and its limit', async () => {
    show();
    expect(await screen.findByText(/No rule or exception that covers Achilles was recognized/)).toHaveTextContent(/doesn't recognize every way to write a path/);
    expect(screen.getByText(/No missed test in this range/)).toBeInTheDocument();
    expect(screen.getByText('Prevention rules').parentElement).toHaveTextContent(local(READ_AT));
  });

  it('with an unread part it shows the note and claims nothing', async () => {
    const note = "Prevention rules: not available in this Cortex XDR tenant, so rules can't be shown.";
    api.getExclusionGaps.mockResolvedValue({ ...NO_GAPS, notes: [note] });
    show(postureStatus({ prevention_rules: MISSING }));
    expect(await screen.findByText(note)).toBeInTheDocument();
    expect(screen.queryByText(/was recognized/)).toBeNull();
    expect(screen.queryByText(/No missed test in this range/)).toBeNull();
    expect(screen.getByText('Prevention rules').parentElement).toHaveTextContent('not available');
  });

  it("with a rule that Achilles can't read it shows the note and claims nothing, though every part was read", async () => {
    const note = "Prevention rules: Achilles can't read every condition of 1 rule (Example rule).";
    api.getExclusionGaps.mockResolvedValue({ ...NO_GAPS, notes: [note, 'cert_unavailable'] });
    show();
    expect(await screen.findByText(note)).toBeInTheDocument();
    expect(screen.queryByText(/was recognized/)).toBeNull();
    expect(screen.queryByText(/No missed test in this range/)).toBeNull();
  });

  it('puts the note codes in words', async () => {
    api.getExclusionGaps.mockResolvedValue({ ...NO_GAPS, notes: ['cert_unavailable', 'cert_thumbprint_unchecked'] });
    show();
    expect(await screen.findByText(/no active signing certificate/)).toBeInTheDocument();
    expect(screen.getByText(/thumbprint that Achilles can't compare/)).toBeInTheDocument();
    expect(screen.queryByText(/cert_/)).toBeNull();
  });

  it('says when its own request failed', async () => {
    api.getExclusionGaps.mockRejectedValue(new Error('502'));
    show();
    expect(await screen.findByText('Could not load this check.')).toBeInTheDocument();
  });
});
