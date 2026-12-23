import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const { caps, sophos, getSettings, getProtectionScore, getHealthCheck, noData } = vi.hoisted(() => ({
  caps: { cortex: true, loaded: true },
  sophos: { configured: false, loading: false },
  getHealthCheck: vi.fn(),
  getSettings: vi.fn(),
  getProtectionScore: vi.fn(),
  // Every other request of the page stays empty.
  noData: () => new Proxy({}, { get: () => () => Promise.reject(new Error('not under test')) }),
}));
vi.mock('@/services/api/analytics', () => ({ analyticsApi: noData() }));
vi.mock('@/services/api/defender', () => ({ defenderApi: noData() }));
vi.mock('@/services/api/crowdstrike', () => ({ crowdstrikeApi: noData() }));
vi.mock('@/services/api/sophosAnalytics', () => ({ sophosAnalyticsApi: { getHealthCheck } }));
vi.mock('@/services/api/agent', () => ({ agentApi: noData() }));
vi.mock('@/services/api/browser', () => ({ browserApi: noData() }));
vi.mock('@/services/api/cortexAnalytics', () => ({ cortexAnalyticsApi: { getProtectionScore } }));
const off = { configured: false, loading: false };
vi.mock('@/hooks/useAnalyticsAuth', () => ({ useAnalyticsAuth: () => off }));
vi.mock('@/hooks/useDefenderConfig', () => ({ useDefenderConfig: () => off }));
vi.mock('@/hooks/useCrowdStrikeConfig', () => ({ useCrowdStrikeConfig: () => off }));
vi.mock('@/hooks/useSophosConfig', () => ({ useSophosConfig: () => sophos }));
// The real useCortexConfig: what it asks depends on the capability.
vi.mock('@/services/api/cortex', () => ({ cortexApi: { getSettings } }));
vi.mock('@/hooks/useOutdatedAgentCount', () => ({ useOutdatedAgentCount: () => ({ outdatedCount: 0 }) }));
vi.mock('@/hooks/useScoringMode', () => ({ useScoringMode: () => ({ scoringMode: 'any-stage' }) }));
vi.mock('@/hooks/usePolling', () => ({ usePolling: () => {} }));
vi.mock('@/hooks/useCapabilities', () => ({ useCapabilities: () => caps }));
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

const { useDashboardData } = await import('../useDashboardData');
type DashboardData = ReturnType<typeof useDashboardData>;
const { default: DashboardPage } = await import('../DashboardPage');
const { TrendOverviewChart } = await import('../components/TrendOverviewChart');

const latest = { timestamp: new Date().toISOString(), score: 62.5, protected: 5, scored: 8, total: 8, checks: [] };
const renderPage = () => render(<MemoryRouter><DashboardPage /></MemoryRouter>);

beforeEach(() => {
  caps.cortex = true;
  sophos.configured = false;
  getHealthCheck.mockReset();
  getSettings.mockReset();
  getSettings.mockResolvedValue({ configured: true });
  getProtectionScore.mockReset();
  getProtectionScore.mockResolvedValue({ latest, trend: [] });
});

describe('Cortex protection score on the dashboard', () => {
  it('has a tile that says it is an Achilles score', async () => {
    renderPage();
    expect(await screen.findByText('62.5%')).toBeInTheDocument();
    expect(screen.getByText('Cortex protection score')).toBeInTheDocument();
    expect(screen.getByText('Achilles score · 5 of 8 endpoints')).toBeInTheDocument();
    expect(screen.getByText('cortex protection score')).toBeInTheDocument();
  });

  it('says from when the score is once it is older than a day', async () => {
    getProtectionScore.mockResolvedValue({ latest: { ...latest, timestamp: '2026-10-13T06:00:00.000Z' }, trend: [] });
    renderPage();
    expect(await screen.findByText('Achilles score · read Oct 13')).toBeInTheDocument();
  });

  it('says how many endpoints are not scored', async () => {
    getProtectionScore.mockResolvedValue({ latest: { ...latest, score: 100, protected: 8, total: 40 }, trend: [] });
    renderPage();
    const sub = await screen.findByText('Achilles score · 32 of 40 not scored');
    expect(sub.closest('[title*="32 of 40 endpoints report nothing the checks can use and are not scored."]')).not.toBeNull();
  });

  it.each([
    ['Cortex XDR', getProtectionScore, (score: number) => ({ latest: { ...latest, score }, trend: [] }), (d: DashboardData) => d.cortexScore?.score],
    ['Sophos', getHealthCheck, (headline: number) => ({ latest: { headline }, trend: [] }), (d: DashboardData) => d.sophosHealth],
  ])('%s: an answer for an earlier range that comes late changes nothing', async (_n, request, answer, shown) => {
    sophos.configured = true;
    let answerFirst: (v: unknown) => void = () => {};
    request.mockReset();
    request.mockReturnValueOnce(new Promise((r) => { answerFirst = r; })).mockResolvedValue(answer(50));
    const { result, rerender } = renderHook(({ preset }) => useDashboardData({ preset }), { initialProps: { preset: '30d' } });
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    rerender({ preset: '7d' });
    await waitFor(() => expect(shown(result.current)).toBe(50));
    await act(async () => { answerFirst(answer(10)); });
    expect(shown(result.current)).toBe(50);
  });

  it.each([
    ['no score', { latest: { ...latest, score: null, scored: 0, total: 0 }, trend: [] }],
    ['nothing read', { latest: null, trend: [] }],
  ])('has neither tile nor series with %s', async (_n, answer) => {
    getProtectionScore.mockResolvedValue(answer);
    renderPage();
    await screen.findByText('Agents online');
    expect(getProtectionScore).toHaveBeenCalled();
    expect(screen.queryByText(/cortex/i)).toBeNull();
  });

  it('asks for no score when Cortex XDR is not configured', async () => {
    getSettings.mockResolvedValue({ configured: false });
    const { result } = renderHook(() => useDashboardData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(getProtectionScore).not.toHaveBeenCalled();
    expect(result.current.cortexScore).toBeNull();
  });

  it('asks nothing at all of a backend without the integration (serverless)', async () => {
    caps.cortex = false;
    const { result } = renderHook(() => useDashboardData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(getSettings).not.toHaveBeenCalled();
    expect(getProtectionScore).not.toHaveBeenCalled();
  });
});

describe('TrendOverviewChart', () => {
  it('gives every series its own colour', () => {
    const { container } = render(
      <TrendOverviewChart data={[]} description="" hasSecureScore hasZtaScore hasSophosScore hasCortexScore rangeLabel="last 30d" />,
    );
    const colours = [...container.querySelectorAll<HTMLElement>('span[style]')].map((s) => s.style.backgroundColor);
    expect(colours).toHaveLength(6);
    expect(new Set(colours).size).toBe(6);
  });
});
