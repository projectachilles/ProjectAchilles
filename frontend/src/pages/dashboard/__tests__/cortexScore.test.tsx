import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const { caps, getSettings, getProtectionScore, noData } = vi.hoisted(() => ({
  caps: { cortex: true, loaded: true },
  getSettings: vi.fn(),
  getProtectionScore: vi.fn(),
  // Every other request of the page stays empty.
  noData: () => new Proxy({}, { get: () => () => Promise.reject(new Error('not under test')) }),
}));
vi.mock('@/services/api/analytics', () => ({ analyticsApi: noData() }));
vi.mock('@/services/api/defender', () => ({ defenderApi: noData() }));
vi.mock('@/services/api/crowdstrike', () => ({ crowdstrikeApi: noData() }));
vi.mock('@/services/api/sophosAnalytics', () => ({ sophosAnalyticsApi: noData() }));
vi.mock('@/services/api/agent', () => ({ agentApi: noData() }));
vi.mock('@/services/api/browser', () => ({ browserApi: noData() }));
vi.mock('@/services/api/cortexAnalytics', () => ({ cortexAnalyticsApi: { getProtectionScore } }));
const off = { configured: false, loading: false };
vi.mock('@/hooks/useAnalyticsAuth', () => ({ useAnalyticsAuth: () => off }));
vi.mock('@/hooks/useDefenderConfig', () => ({ useDefenderConfig: () => off }));
vi.mock('@/hooks/useCrowdStrikeConfig', () => ({ useCrowdStrikeConfig: () => off }));
vi.mock('@/hooks/useSophosConfig', () => ({ useSophosConfig: () => off }));
// The real useCortexConfig: what it asks depends on the capability.
vi.mock('@/services/api/cortex', () => ({ cortexApi: { getSettings } }));
vi.mock('@/hooks/useOutdatedAgentCount', () => ({ useOutdatedAgentCount: () => ({ outdatedCount: 0 }) }));
vi.mock('@/hooks/useScoringMode', () => ({ useScoringMode: () => ({ scoringMode: 'any-stage' }) }));
vi.mock('@/hooks/usePolling', () => ({ usePolling: () => {} }));
vi.mock('@/hooks/useCapabilities', () => ({ useCapabilities: () => caps }));
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

const { useDashboardData } = await import('../useDashboardData');
const { default: DashboardPage } = await import('../DashboardPage');
const { TrendOverviewChart } = await import('../components/TrendOverviewChart');

const latest = { timestamp: new Date().toISOString(), score: 62.5, protected: 5, scored: 8, total: 8, checks: [] };
const renderPage = () => render(<MemoryRouter><DashboardPage /></MemoryRouter>);

beforeEach(() => {
  caps.cortex = true;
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
