import { StrictMode } from 'react';
import { it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const api = vi.hoisted(() => ({
  getSettings: vi.fn().mockResolvedValue({ configured: true, permission_mode: 'read_only' }),
  getSyncStatus: vi.fn().mockResolvedValue({ inProgress: false }),
  getActionHistory: vi.fn().mockResolvedValue([]),
  triggerSync: vi.fn().mockResolvedValue({ started: true, inProgress: true }),
  waitForSync: vi.fn().mockResolvedValue({ inProgress: false }),
}));
vi.mock('@/services/api/sentinelone', () => ({ sentinelOneApi: api }));
vi.mock('@/services/api/sentineloneAnalytics', () => ({ sentineloneAnalyticsApi: { getAlerts: vi.fn().mockResolvedValue({ total: 0 }) } }));
vi.mock('@/services/api/edrReadiness', () => ({ edrReadinessApi: { get: vi.fn().mockResolvedValue(null) } }));

const { SentinelOneConfig } = await import('../SentinelOneConfig');

it('Sync now ends under StrictMode too', async () => {
  render(<StrictMode><SentinelOneConfig /></StrictMode>);
  await userEvent.click(await screen.findByRole('button', { name: /Sync now/ }));
  await waitFor(() => expect(api.waitForSync).toHaveBeenCalled());
  await waitFor(() => expect(screen.getByRole('button', { name: /Sync now/ })).toBeEnabled());
});
