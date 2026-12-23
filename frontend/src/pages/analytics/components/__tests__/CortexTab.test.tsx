import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { DateRangeValue } from '@/lib/timeRange';
import { COUNTS, NO_GAPS, NOT_READ, postureStatus, PROTECTION, READ_AT } from './cortexPostureFixtures';

const cx = vi.hoisted(() => ({
  getAlertSummary: vi.fn(),
  getAlertTrend: vi.fn(),
  getTechniqueCoverage: vi.fn(),
  getAlerts: vi.fn(),
  getPostureStatus: vi.fn(),
  getProtectionScore: vi.fn(),
  getEndpointHealth: vi.fn(),
  getProfiles: vi.fn(),
  getExclusionGaps: vi.fn(),
}));
const conn = vi.hoisted(() => ({
  getSyncStatus: vi.fn(),
  triggerSync: vi.fn(),
  waitForSync: vi.fn(),
  getAutoResolveStatus: vi.fn(),
  getAutoResolveReceipts: vi.fn(),
}));

vi.mock('@/services/api/cortexAnalytics', () => ({ cortexAnalyticsApi: cx }));
vi.mock('@/services/api/cortex', () => ({ cortexApi: conn }));
vi.mock('@/services/api/analytics', () => ({ analyticsApi: { getDefenseScoreTrend: vi.fn().mockResolvedValue([]) } }));

vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

const { default: CortexTab } = await import('../CortexTab');

const RANGE: DateRangeValue = { preset: 'custom', from: '2026-12-01T00:00:00.000Z', to: '2026-12-22T00:00:00.000Z' };
const counts = {
  bySource: { all: 9, test: 4, organic: 5 },
  bySeverity: { high: 9 },
  autoResolved: 0,
  linkedOpen: 1,
  byPrevention: { prevented: 6, detected_only: 3, kill_failed: 0 },
};
const coverage = {
  overall: { executions: 4, prevented: 1, detectedOnly: 1, missed: 2, detectionRate: 50, preventionRate: 25, testedTechniques: 1, detectedTechniques: 1 },
  byTechnique: [{ technique: 'T1059', name: null, executions: 4, prevented: 1, detectedOnly: 1, missed: 2, alerts: 2 }],
};

const renderTab = () => render(<MemoryRouter><CortexTab dateRange={RANGE} /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  cx.getAlertSummary.mockResolvedValue({ total: 9, bySeverity: { high: 9 }, byStatus: {}, recentHigh: [], recentMedium: [], counts });
  cx.getAlertTrend.mockResolvedValue([]);
  cx.getTechniqueCoverage.mockResolvedValue(coverage);
  cx.getAlerts.mockResolvedValue({ data: [], total: 0, page: 1, pageSize: 10, counts });
  cx.getPostureStatus.mockResolvedValue(postureStatus());
  cx.getProtectionScore.mockResolvedValue({ latest: PROTECTION, trend: [{ timestamp: READ_AT, score: null }, { timestamp: READ_AT, score: 62.5 }] });
  cx.getEndpointHealth.mockResolvedValue({ latest: { timestamp: READ_AT, counts: COUNTS }, trend: [] });
  cx.getProfiles.mockResolvedValue({ state: 'ok', items: [] });
  cx.getExclusionGaps.mockResolvedValue(NO_GAPS);
  conn.getSyncStatus.mockResolvedValue({ lastAlertSync: READ_AT, lastError: null });
  conn.triggerSync.mockResolvedValue({ started: true, inProgress: true });
  conn.waitForSync.mockResolvedValue({ inProgress: false });
  conn.getAutoResolveStatus.mockResolvedValue({ mode: 'dry_run', permission_mode: 'response', counts: { last24h: 0, last7d: 0, last30d: 0 } });
  conn.getAutoResolveReceipts.mockResolvedValue({ items: [] });
});

describe('CortexTab', () => {
  it('shows the Achilles protection score as ours', async () => {
    renderTab();
    expect(await screen.findByText('62.5')).toBeInTheDocument();
    expect(screen.getAllByText('Achilles protection score').length).toBeGreaterThan(0);
    expect(screen.getByText('5 of 8 endpoints pass every check they report')).toBeInTheDocument();
    // Once on the tile, once on the card with the checks.
    expect(screen.getAllByText('1 of 9 endpoints reports nothing the checks can use and is not scored.')).toHaveLength(2);
    expect(screen.getByText(/calculated by Achilles, not by Palo Alto Networks/)).toBeInTheDocument();
  });

  it('a null score with no endpoints shows words, not zero', async () => {
    cx.getProtectionScore.mockResolvedValue({ latest: { ...PROTECTION, score: null, protected: 0, scored: 0, total: 0 }, trend: [] });
    renderTab();
    expect((await screen.findAllByText('Cortex XDR lists no endpoints, so there is nothing to score.')).length).toBe(2);
    expect(screen.queryByText(/endpoints pass every check/)).toBeNull();
  });

  it('says that posture was not read yet', async () => {
    cx.getPostureStatus.mockResolvedValue(NOT_READ);
    cx.getProtectionScore.mockResolvedValue({ latest: null, trend: [] });
    cx.getEndpointHealth.mockResolvedValue({ latest: null, trend: [] });
    renderTab();
    expect((await screen.findAllByText(/Not read yet/)).length).toBeGreaterThanOrEqual(3);
  });

  it('marks on the tile that a refused read left an older score', async () => {
    cx.getPostureStatus.mockResolvedValue(postureStatus({ endpoints: { state: 'refused', count: null } }));
    renderTab();
    expect(await screen.findByText(/^from the last good read, /)).toBeInTheDocument();
  });

  describe('the age of the score on the tile', () => {
    const latest = (hoursAgo: number) => {
      const timestamp = new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
      cx.getProtectionScore.mockResolvedValue({ latest: { ...PROTECTION, timestamp }, trend: [] });
      return `read ${new Date(timestamp).toLocaleString()}`;
    };

    it('is shown when the status could not be loaded', async () => {
      const age = latest(1);
      cx.getPostureStatus.mockRejectedValue(new Error('502'));
      renderTab();
      expect(await screen.findByText(age)).toBeInTheDocument();
    });

    it('is shown when the last good read is over a day old', async () => {
      const age = latest(25);
      renderTab();
      expect(await screen.findByText(age)).toBeInTheDocument();
    });

    it('is left out for a recent, good read', async () => {
      const age = latest(1);
      renderTab();
      await screen.findByText('62.5');
      expect(screen.queryByText(age)).toBeNull();
    });
  });

  it('a failed alert summary never reads as "no alerts"', async () => {
    cx.getAlertSummary.mockRejectedValue(new Error('502'));
    renderTab();
    expect(await screen.findAllByText('Alert summary unavailable')).toHaveLength(2);
    expect(screen.queryByText(/No Cortex XDR alerts in/)).toBeNull();
  });

  it('Sync Now ends under StrictMode too', async () => {
    render(<StrictMode><MemoryRouter><CortexTab dateRange={RANGE} /></MemoryRouter></StrictMode>);
    await screen.findByText('62.5');
    const button = screen.getByRole('button', { name: /Sync Now/ });
    fireEvent.click(button);
    await waitFor(() => expect(conn.waitForSync).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: /Sync Now/ })).toBeEnabled());
  });

  it('says the score could not be loaded', async () => {
    cx.getProtectionScore.mockRejectedValue(new Error('502'));
    renderTab();
    expect(await screen.findByText('Protection score unavailable')).toBeInTheDocument();
  });

  it('shows the response split and what other sources count as', async () => {
    renderTab();
    expect(await screen.findByText(/3 detected only/)).toBeInTheDocument();
    expect(screen.getByText(/Only an alert of the endpoint agent can count as prevented/)).toBeInTheDocument();
  });

  it('says when no alert names a tested technique', async () => {
    cx.getTechniqueCoverage.mockResolvedValue({ ...coverage, byTechnique: [{ ...coverage.byTechnique[0], alerts: 0 }] });
    renderTab();
    expect(await screen.findByText(/None of the 9 Cortex XDR alerts in this range names a tested technique/)).toBeInTheDocument();
  });

  it('is silent about techniques when an alert names one', async () => {
    renderTab();
    await screen.findByText('62.5');
    expect(screen.queryByText(/names a tested technique/)).toBeNull();
  });

  it('shows the last sync error', async () => {
    conn.getSyncStatus.mockResolvedValue({ lastAlertSync: null, lastError: { stage: 'alerts', message: 'HTTP 401', at: READ_AT } });
    renderTab();
    expect(await screen.findByText('alerts: HTTP 401')).toBeInTheDocument();
  });

  it('Sync Now reads everything again, posture status included', async () => {
    renderTab();
    await screen.findByText('62.5');
    const before = cx.getPostureStatus.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: /Sync Now/ }));
    await waitFor(() => expect(cx.getPostureStatus.mock.calls.length).toBe(before + 1));
    expect(cx.getProtectionScore.mock.calls.length).toBe(2);
  });
});
