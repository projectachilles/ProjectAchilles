import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';

const caps = vi.hoisted(() => ({ sentinelone: false, sophos: false, cortex: false, alerting: true, preExecutionNotices: false, runReadings: false }));
const getS1Settings = vi.hoisted(() => vi.fn());
const getSophosSettings = vi.hoisted(() => vi.fn());
const getCortexSettings = vi.hoisted(() => vi.fn());

vi.mock('@/hooks/useCapabilities', () => ({ useCapabilities: () => ({ preExecutionNotices: caps.preExecutionNotices, sentinelone: caps.sentinelone, sophos: caps.sophos, cortex: caps.cortex, alerting: caps.alerting, runReadings: caps.runReadings }) }));
vi.mock('@/hooks/useAnalyticsAuth', () => ({ useAnalyticsAuth: () => ({ configured: false }) }));
vi.mock('@/services/api/integrations', () => ({
  integrationsApi: {
    getAzureSettings: () => Promise.resolve({ configured: false }),
    getDefenderSettings: () => Promise.resolve({ configured: false }),
    getCrowdStrikeSettings: () => Promise.resolve({ configured: false }),
  },
}));
const getAlertSettings = vi.hoisted(() => vi.fn());
vi.mock('@/services/api/alerts', () => ({ alertsApi: { getAlertSettings } }));
vi.mock('@/services/api/sentinelone', () => ({ sentinelOneApi: { getSettings: getS1Settings } }));
vi.mock('@/services/api/sophos', () => ({ sophosApi: { getSettings: getSophosSettings } }));
vi.mock('@/services/api/cortex', () => ({ cortexApi: { getSettings: getCortexSettings } }));
const getNoticeSettings = vi.hoisted(() => vi.fn());
vi.mock('@/services/api/notices', () => ({ noticesApi: { getSettings: getNoticeSettings } }));
const getReadingsSettings = vi.hoisted(() => vi.fn());
vi.mock('@/services/api/runReadings', () => ({ runReadingsApi: { getSettings: getReadingsSettings } }));
// The config forms render only when a card is opened; stub them to keep this test about the grid.
vi.mock('../AnalyticsConfig', () => ({ AnalyticsConfig: () => null }));
vi.mock('../AzureConfig', () => ({ AzureConfig: () => null }));
vi.mock('../DefenderConfig', () => ({ DefenderConfig: () => null }));
vi.mock('../CrowdStrikeConfig', () => ({ CrowdStrikeConfig: () => null }));
vi.mock('../SentinelOneConfig', () => ({ SentinelOneConfig: () => null }));
vi.mock('../SophosConfig', () => ({ SophosConfig: () => null }));
vi.mock('../CortexConfig', () => ({ CortexConfig: () => null }));
vi.mock('../AlertsConfig', () => ({ AlertsConfig: () => null }));
vi.mock('../PreExecutionNoticesConfig', () => ({ PreExecutionNoticesConfig: () => null }));
vi.mock('../RunReadingsConfig', () => ({ RunReadingsConfig: () => null }));

import { IntegrationsTab } from '../IntegrationsTab';

describe('IntegrationsTab SentinelOne card', () => {
  beforeEach(() => {
    getS1Settings.mockReset().mockResolvedValue({ configured: false });
    getSophosSettings.mockReset().mockResolvedValue({ configured: false });
    getCortexSettings.mockReset().mockResolvedValue({ configured: false });
    getAlertSettings.mockReset().mockResolvedValue({ configured: false });
    getNoticeSettings.mockReset().mockResolvedValue({ enabled: false });
    caps.alerting = true;
    caps.cortex = false;
    caps.preExecutionNotices = false;
    caps.runReadings = false;
    getReadingsSettings.mockReset().mockResolvedValue({ configured: false, enabled: false });
  });

  it('is hidden, and its settings never requested, when the backend lacks the capability (Vercel)', () => {
    caps.sentinelone = false;
    render(<IntegrationsTab />);
    expect(screen.queryByText('SentinelOne')).toBeNull();
    expect(screen.getByText('CrowdStrike Falcon')).toBeTruthy();
    expect(getS1Settings).not.toHaveBeenCalled();
  });

  it('is shown when the capability is true', () => {
    caps.sentinelone = true;
    render(<IntegrationsTab />);
    expect(screen.getByText('SentinelOne')).toBeTruthy();
    expect(getS1Settings).toHaveBeenCalled();
  });

  it('Sophos card is hidden, and its settings never requested, without the capability', () => {
    caps.sophos = false;
    render(<IntegrationsTab />);
    expect(screen.queryByText('Sophos Intercept X')).toBeNull();
    expect(getSophosSettings).not.toHaveBeenCalled();
  });

  it('Sophos card is shown when the capability is true', () => {
    caps.sophos = true;
    render(<IntegrationsTab />);
    expect(screen.getByText('Sophos Intercept X')).toBeTruthy();
    expect(getSophosSettings).toHaveBeenCalled();
    caps.sophos = false;
  });

  it('Cortex XDR card is hidden, and its settings never requested, without the capability', () => {
    render(<IntegrationsTab />);
    expect(screen.queryByText('Palo Alto Cortex XDR')).toBeNull();
    expect(getCortexSettings).not.toHaveBeenCalled();
  });

  it('Cortex XDR card shows its status when the capability is true', async () => {
    caps.cortex = true;
    getCortexSettings.mockResolvedValue({ configured: true });
    render(<IntegrationsTab />);
    const card = screen.getByText('Palo Alto Cortex XDR').closest('div.rounded-lg') as HTMLElement;
    expect(await within(card).findByText('connected')).toBeTruthy();
  });

  it('Cortex XDR settings that could not be read show as an error, not as "not configured"', async () => {
    caps.cortex = true;
    getCortexSettings.mockRejectedValue(new Error('502'));
    render(<IntegrationsTab />);
    const card = screen.getByText('Palo Alto Cortex XDR').closest('div.rounded-lg') as HTMLElement;
    expect(await within(card).findByText('error')).toBeTruthy();
  });

  it('the Alerts & Notifications card is hidden, and its settings never requested, without alerting (Vercel)', () => {
    caps.alerting = false;
    render(<IntegrationsTab />);
    expect(screen.queryByText('Alerts & Notifications')).toBeNull();
    expect(getAlertSettings).not.toHaveBeenCalled();
  });

  it('the Alerts & Notifications card is shown when the backend has alerting', () => {
    render(<IntegrationsTab />);
    expect(screen.getByText('Alerts & Notifications')).toBeTruthy();
    expect(getAlertSettings).toHaveBeenCalled();
  });

  it('the Pre-execution notices badge reflects saved settings before its dialog is opened', async () => {
    caps.preExecutionNotices = true;
    getNoticeSettings.mockResolvedValue({ enabled: true });
    render(<IntegrationsTab />);
    const card = screen.getByText('Pre-execution notices').closest('div.rounded-lg') as HTMLElement;
    expect(await within(card).findByText('connected')).toBeTruthy();
  });

  it('never requests notice settings when the backend lacks the capability (Vercel)', () => {
    render(<IntegrationsTab />);
    expect(screen.queryByText('Pre-execution notices')).toBeNull();
    expect(getNoticeSettings).not.toHaveBeenCalled();
  });

  it('the Run readings card is hidden, and its settings never requested, without the capability (Vercel)', () => {
    render(<IntegrationsTab />);
    expect(screen.queryByText('Run readings')).toBeNull();
    expect(getReadingsSettings).not.toHaveBeenCalled();
  });

  it('the Run readings badge says connected only while readings are switched on', async () => {
    caps.runReadings = true;
    getReadingsSettings.mockResolvedValue({ configured: true, enabled: true });
    const { unmount } = render(<IntegrationsTab />);
    const card = screen.getByText('Run readings').closest('div.rounded-lg') as HTMLElement;
    expect(await within(card).findByText('connected')).toBeTruthy();
    unmount();

    // A saved key with readings off is not "connected": nothing is being sent.
    getReadingsSettings.mockResolvedValue({ configured: true, enabled: false });
    render(<IntegrationsTab />);
    await Promise.resolve();
    const off = screen.getByText('Run readings').closest('div.rounded-lg') as HTMLElement;
    expect(within(off).queryByText('connected')).toBeNull();
  });
});
