import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const api = vi.hoisted(() => ({
  getSettings: vi.fn(),
  saveSettings: vi.fn(),
  testConnection: vi.fn(),
  deleteSettings: vi.fn(),
  triggerSync: vi.fn(),
  getSyncStatus: vi.fn(),
  waitForSync: vi.fn(),
  getAutoResolveStatus: vi.fn(),
  setAutoResolveMode: vi.fn(),
  getAutoResolveReceipts: vi.fn(),
}));
vi.mock('@/services/api/cortex', () => ({ cortexApi: api }));

const getEsReadiness = vi.hoisted(() => vi.fn());
vi.mock('@/services/api/edrReadiness', () => ({ edrReadinessApi: { get: getEsReadiness } }));

const { CortexConfig } = await import('../CortexConfig');
const { CortexAutoResolveSection } = await import('../CortexAutoResolveSection');

const URL_A = 'https://api-acme.xdr.eu.paloaltonetworks.com';
const URL_B = 'https://api-other.xdr.eu.paloaltonetworks.com';
const configured = {
  configured: true, env_configured: false, api_url: URL_A, api_key_id: '7', api_key_set: true, key_type: 'advanced',
  permission_mode: 'read_only', poll_interval_minutes: 5, backfill_days: 30, auto_resolve_mode: 'disabled',
};
const idle = {
  lastAlertSync: null, late_alerts_limited: false, skippedAlerts: 0, duplicateAlerts: 0, duplicateAlertsAt: null,
  lastSyncResult: null, lastAttemptAt: null, lastError: null, inProgress: false,
};
const testOk = {
  success: true, message: 'Connected to Cortex XDR.',
  alerts: { ok: true, detail: 'Alerts API v2: 12 alert(s) in the last 24 hours' },
  endpoints: { ok: true, detail: '40 endpoint(s) visible' },
};
const counts = { last24h: 1, last7d: 2, last30d: 3 };
const noCounts = { last24h: 0, last7d: 0, last30d: 0 };
const autoStatus = { mode: 'disabled', permission_mode: 'read_only', counts, dry_run_counts: noCounts, lastAutoResolve: null };

const urlField = () => screen.findByLabelText('API URL');
const keyField = () => screen.getByLabelText('API key');
const button = (name: RegExp) => screen.getByRole('button', { name });

beforeEach(() => {
  vi.resetAllMocks();
  api.getSettings.mockResolvedValue({ configured: false, env_configured: false });
  api.getSyncStatus.mockResolvedValue(idle);
  api.testConnection.mockResolvedValue(testOk);
  api.saveSettings.mockResolvedValue({ success: true });
  api.getAutoResolveStatus.mockResolvedValue(autoStatus);
  api.getAutoResolveReceipts.mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 });
  getEsReadiness.mockResolvedValue(null);
});

async function fillNew(url = URL_A) {
  await userEvent.type(await urlField(), url);
  await userEvent.type(screen.getByLabelText('API key ID'), '7');
  await userEvent.type(keyField(), 'the-secret-key');
}

describe('CortexConfig', () => {
  it('starts with an Advanced key in read-only mode, and says once that no live tenant was seen', async () => {
    render(<CortexConfig />);
    await urlField();
    expect(screen.getByLabelText('Key type')).toHaveValue('advanced');
    expect(screen.getByLabelText('Permission mode')).toHaveValue('read_only');
    expect(screen.getAllByText(/not yet validated on a live tenant/i)).toHaveLength(1);
    expect(button(/^Save Settings/)).toBeDisabled();
  });

  it('corrects a pasted console URL in the field, visibly', async () => {
    render(<CortexConfig />);
    await userEvent.type(await urlField(), 'https://acme.xdr.eu.paloaltonetworks.com/alerts');
    await userEvent.tab();
    expect(await urlField()).toHaveValue(URL_A);
    expect(screen.getByText(/Corrected: added “api-”/)).toBeInTheDocument();
  });

  it('leaves another host as typed and shows why the backend refuses it', async () => {
    api.testConnection.mockRejectedValue(new Error('Cortex XDR API URL must be a *.paloaltonetworks.com host'));
    render(<CortexConfig />);
    await fillNew('https://example.com/x');
    await userEvent.click(button(/Test Connection/));
    expect(await screen.findByText(/must be a \*\.paloaltonetworks\.com host/)).toBeInTheDocument();
    expect(await urlField()).toHaveValue('https://example.com/x');
  });

  it('Test shows alerts and endpoints separately, and checks Elasticsearch', async () => {
    api.testConnection.mockResolvedValue({ ...testOk, endpoints: { ok: false, detail: 'HTTP 403' } });
    render(<CortexConfig />);
    await fillNew();
    await userEvent.click(button(/Test Connection/));
    expect(await screen.findByText('Alerts API v2: 12 alert(s) in the last 24 hours')).toBeInTheDocument();
    expect(screen.getByText('HTTP 403')).toBeInTheDocument();
    expect(getEsReadiness).toHaveBeenCalledWith('cortex', true);
    expect(api.testConnection).toHaveBeenCalledWith({ api_url: URL_A, api_key_id: '7', api_key: 'the-secret-key', key_type: 'advanced' });
  });

  it('a refused test shows both answers and saves nothing', async () => {
    api.testConnection.mockResolvedValue({
      success: false, error: 'HTTP 401', alerts: { ok: false, detail: 'alerts: HTTP 401' }, endpoints: { ok: false, detail: 'endpoints: HTTP 401' },
    });
    render(<CortexConfig />);
    await fillNew();
    await userEvent.click(button(/^Save Settings/));
    expect(await screen.findByText('alerts: HTTP 401')).toBeInTheDocument();
    expect(screen.getByText('endpoints: HTTP 401')).toBeInTheDocument();
    expect(api.saveSettings).not.toHaveBeenCalled();
  });

  it('a save clears the key field and reports the status', async () => {
    const onStatusChange = vi.fn();
    render(<CortexConfig onStatusChange={onStatusChange} />);
    await fillNew();
    api.getSettings.mockResolvedValue(configured);
    await userEvent.click(button(/^Save Settings/));
    expect(await screen.findByText(/Cortex XDR settings saved/)).toBeInTheDocument();
    expect(keyField()).toHaveValue('');
    expect(document.body.innerHTML).not.toContain('the-secret-key');
    expect(onStatusChange).toHaveBeenLastCalledWith(true);
    expect(api.saveSettings).toHaveBeenCalledWith({
      api_url: URL_A, api_key_id: '7', api_key: 'the-secret-key', key_type: 'advanced', label: '',
      permission_mode: 'read_only', poll_interval_minutes: 5, backfill_days: 30,
    });
  });

  it('a save whose Elasticsearch key cannot write shows "Saved, but not syncing" instead of success', async () => {
    api.saveSettings.mockResolvedValue({
      success: true,
      elasticsearch: {
        status: 'not_ready', checked_at: '2026-12-22T10:00:00.000Z', privileges_checked: true,
        missing: [{ index: 'achilles-cortex', privileges: ['create_index'] }], recommended: [],
      },
    });
    render(<CortexConfig />);
    await fillNew();
    api.getSettings.mockResolvedValue(configured);
    await userEvent.click(button(/^Save Settings/));
    expect(await screen.findByText('Saved, but not syncing')).toBeInTheDocument();
    expect(screen.queryByText(/settings saved/)).not.toBeInTheDocument();
  });

  it('shows the refusal of a save, not a blank', async () => {
    api.saveSettings.mockRejectedValue(new Error('EDR integrations are shared by every organization in this deployment'));
    render(<CortexConfig />);
    await fillNew();
    await userEvent.click(button(/^Save Settings/));
    expect(await screen.findByText(/shared by every organization/)).toBeInTheDocument();
  });

  it('shows why the settings could not be read, offers no empty form, and tries again', async () => {
    api.getSettings.mockRejectedValueOnce(new Error('Forbidden: integrations:read'));
    render(<CortexConfig />);
    expect(await screen.findByText(/Forbidden: integrations:read/)).toBeInTheDocument();
    expect(screen.queryByLabelText('API URL')).toBeNull();
    api.getSettings.mockResolvedValue(configured);
    await userEvent.click(button(/Try again/));
    expect(await urlField()).toHaveValue(URL_A);
  });

  it('never prefills the key', async () => {
    api.getSettings.mockResolvedValue(configured);
    render(<CortexConfig />);
    await urlField();
    expect(keyField()).toHaveValue('');
    expect(keyField()).toHaveAttribute('type', 'password');
    expect(screen.getByText(/A key is saved/)).toBeInTheDocument();
  });

  it.each([
    ['API URL', URL_B],
    ['API key ID', '8'],
  ])('another %s needs the key again, and says so before anything is sent', async (label, value) => {
    api.getSettings.mockResolvedValue(configured);
    render(<CortexConfig />);
    await urlField();
    const field = screen.getByLabelText(label);
    await userEvent.clear(field);
    await userEvent.type(field, value);
    await userEvent.tab();
    expect(screen.getByText(/saved key is only used with the saved URL and key ID/)).toBeInTheDocument();
    expect(button(/Test Connection/)).toBeDisabled();
    expect(button(/^Update Settings/)).toBeDisabled();
    await userEvent.type(keyField(), 'new-key');
    expect(button(/^Update Settings/)).toBeEnabled();
  });

  it('another API URL: says that auto-resolve is off for the new tenant, before and after the save', async () => {
    api.getSettings.mockResolvedValue({ ...configured, permission_mode: 'response', auto_resolve_mode: 'enabled' });
    render(<CortexConfig />);
    const field = await urlField();
    expect(screen.queryByText(/chosen per tenant/)).toBeNull();
    await userEvent.clear(field);
    await userEvent.type(field, URL_B);
    expect(screen.getByText(/chosen per tenant/)).toBeInTheDocument();
    await userEvent.type(keyField(), 'new-key');
    api.getSettings.mockResolvedValue({ ...configured, api_url: URL_B, permission_mode: 'response', auto_resolve_mode: 'disabled' });
    await userEvent.click(button(/^Update Settings/));
    expect(await screen.findByText('Auto-resolve is off for this tenant.')).toBeInTheDocument();
  });

  it('a tenant whose mode was chosen earlier is not reported as off', async () => {
    api.getSettings.mockResolvedValue({ ...configured, permission_mode: 'response' });
    render(<CortexConfig />);
    const field = await urlField();
    await userEvent.clear(field);
    await userEvent.type(field, URL_B);
    await userEvent.type(keyField(), 'new-key');
    api.getSettings.mockResolvedValue({ ...configured, api_url: URL_B, permission_mode: 'response', auto_resolve_mode: 'enabled' });
    await userEvent.click(button(/^Update Settings/));
    expect(await screen.findByText(/Auto-resolve is enabled for this tenant, as chosen earlier/)).toBeInTheDocument();
  });

  it('read-only while auto-resolve is enabled: warns, saves without a connection test, and says it is off', async () => {
    api.getSettings.mockResolvedValue({ ...configured, permission_mode: 'response', auto_resolve_mode: 'enabled' });
    render(<CortexConfig />);
    await urlField();
    await userEvent.selectOptions(screen.getByLabelText('Permission mode'), 'read_only');
    expect(screen.getByText(/Saving this switches auto-resolve off/)).toBeInTheDocument();
    api.getSettings.mockResolvedValue(configured);
    await userEvent.click(button(/^Update Settings/));
    expect(await screen.findByText('Auto-resolve was switched off.')).toBeInTheDocument();
    // An expired key must not keep the organization from taking the right to write away.
    expect(api.testConnection).not.toHaveBeenCalled();
    expect(api.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ permission_mode: 'read_only', api_key: undefined }));
  });

  it('environment variables: fields read-only, no save or disconnect; test, sync and auto-resolve stay', async () => {
    api.getSettings.mockResolvedValue({ ...configured, env_configured: true, permission_mode: 'response' });
    render(<CortexConfig />);
    expect(await screen.findByText(/Environment variable configuration detected/)).toBeInTheDocument();
    for (const label of ['API URL', 'API key ID', 'API key', 'Key type', 'Label (optional)', 'Permission mode', 'Polling interval (minutes)', 'Initial backfill (days)']) {
      expect(screen.getByLabelText(label)).toBeDisabled();
    }
    expect(screen.queryByRole('button', { name: /Settings$/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Disconnect/ })).toBeNull();
    expect(button(/Sync now/)).toBeEnabled();
    await userEvent.click(button(/Test Connection/));
    expect(await screen.findByText('40 endpoint(s) visible')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Alert auto-resolution'));
    await userEvent.click(await screen.findByLabelText(/^Enabled/));
    expect(api.setAutoResolveMode).toHaveBeenCalledWith('enabled');
  });

  it('disconnects after a confirmation and empties the form', async () => {
    api.getSettings.mockResolvedValue(configured);
    api.deleteSettings.mockResolvedValue({ success: true });
    const onStatusChange = vi.fn();
    render(<CortexConfig onStatusChange={onStatusChange} />);
    await urlField();
    await userEvent.click(button(/Disconnect/));
    await userEvent.click(button(/Confirm Disconnect/));
    await waitFor(() => expect(onStatusChange).toHaveBeenLastCalledWith(false));
    expect(await urlField()).toHaveValue('');
    expect(screen.queryByText('Alert sync')).toBeNull();
  });
});

describe('CortexConfig: sync status', () => {
  beforeEach(() => { api.getSettings.mockResolvedValue(configured); });

  it('shows a refused sync and a status that can not be read', async () => {
    api.triggerSync.mockRejectedValue(new Error('403: shared by every organization'));
    api.getSyncStatus.mockRejectedValue(new Error('502 upstream'));
    render(<CortexConfig />);
    expect(await screen.findByText(/502 upstream/)).toBeInTheDocument();
    await userEvent.click(button(/Sync now/));
    expect(await screen.findByText(/403: shared by every organization/)).toBeInTheDocument();
  });

  it('a reset while a sync runs says that nothing was reset', async () => {
    api.triggerSync.mockResolvedValue({ started: false, inProgress: true });
    api.waitForSync.mockResolvedValue(idle);
    render(<CortexConfig />);
    await urlField();
    await userEvent.click(button(/Re-backfill/));
    expect(api.triggerSync).toHaveBeenCalledWith(true);
    expect(await screen.findByText(/already running.*was not started/)).toBeInTheDocument();
  });

  it('names skipped and repeated alerts, the late-alert limit and the last error', async () => {
    api.getSyncStatus.mockResolvedValue({
      ...idle, skippedAlerts: 4, duplicateAlerts: 2, duplicateAlertsAt: '2026-12-22T10:00:00.000Z', late_alerts_limited: true,
      lastError: { stage: 'alerts', message: 'HTTP 500', at: '2026-12-22T10:00:00.000Z' },
    });
    render(<CortexConfig />);
    expect(await screen.findByText(/4 alert\(s\) skipped/)).toBeInTheDocument();
    expect(screen.getByText(/2 alert\(s\) came twice/)).toBeInTheDocument();
    expect(screen.getByText(/more than 14 days/)).toBeInTheDocument();
    expect(screen.getByText('alerts: HTTP 500')).toBeInTheDocument();
  });

  it('says each posture part in words, and never a number for one that was not read', async () => {
    const at = '2026-12-22T10:00:00.000Z';
    api.getSyncStatus.mockResolvedValue({
      ...idle,
      lastSyncResult: { timestamp: at, posture: { protectionScore: null, durationMs: 1, parts: {
        endpoints: { state: 'ok', count: 0, at },
        profiles: { state: 'not_available', count: null, at },
        prevention_rules: { state: 'refused', count: null, at },
        legacy_exceptions: { state: 'error', count: null, error: 'HTTP 500', at },
      } } },
    });
    render(<CortexConfig />);
    expect(await screen.findByText('Read (0)')).toBeInTheDocument();
    expect(screen.getByText('Not available in this tenant')).toBeInTheDocument();
    expect(screen.getByText("Refused: the key's role can't read it")).toBeInTheDocument();
    expect(screen.getByText('Failed: HTTP 500')).toBeInTheDocument();
  });

  it('a last sync without a posture pass says so', async () => {
    api.getSyncStatus.mockResolvedValue({ ...idle, lastSyncResult: { timestamp: '2026-12-22T10:00:00.000Z' } });
    render(<CortexConfig />);
    expect(await screen.findByText(/Posture is read every 6 hours/)).toBeInTheDocument();
  });
});

describe('CortexAutoResolveSection', () => {
  const open = async (permissionMode: 'read_only' | 'response' = 'response') => {
    render(<CortexAutoResolveSection permissionMode={permissionMode} />);
    await userEvent.click(screen.getByText('Alert auto-resolution'));
  };
  const receipt = {
    alert_id: '1', alert_title: 'Credential theft', severity: 'high', source_type: 'agent', achilles_test_uuid: 'abcdef12-0000',
    auto_resolved_at: '2026-12-22T10:00:00Z', auto_resolve_dry_run_at: null, auto_resolve_mode: 'enabled', auto_resolve_error: null,
  };

  it('says which test alerts stay open for a person', async () => {
    await open();
    expect(await screen.findByText(/stay open for a person/)).toBeInTheDocument();
  });

  it('locks Enabled in read-only mode and leaves dry run', async () => {
    await open('read_only');
    expect(await screen.findByLabelText(/^Enabled/)).toBeDisabled();
    expect(screen.getByLabelText(/^Dry-run/)).toBeEnabled();
  });

  it('shows the refusal of a mode change and keeps the mode', async () => {
    api.setAutoResolveMode.mockRejectedValue(new Error('cannot be changed from an organization account'));
    await open();
    await userEvent.click(await screen.findByLabelText(/^Dry-run/));
    expect(await screen.findByText(/cannot be changed from an organization account/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^Disabled/)).toBeChecked();
  });

  it('shows the last pass: errors and what it left', async () => {
    api.getAutoResolveStatus.mockResolvedValue({
      ...autoStatus, mode: 'enabled', permission_mode: 'response',
      lastAutoResolve: { mode: 'enabled', candidates: 30, patched: 12, wouldPatch: 0, skipped: 0, errors: ['55: HTTP 403'], leftForNextPass: 17, durationMs: 1 },
    });
    await open();
    expect(await screen.findByText('55: HTTP 403')).toBeInTheDocument();
    expect(screen.getByText(/17 left for the next pass/)).toBeInTheDocument();
  });

  it('an unconfirmed receipt needs a look in Cortex and does not read as resolved', async () => {
    api.getAutoResolveReceipts.mockResolvedValue({
      items: [receipt, { ...receipt, alert_id: '2', source_type: 'other', auto_resolve_error: 'unconfirmed' }], total: 2, limit: 20, offset: 0,
    });
    await open();
    expect(await screen.findByText('Resolved')).toBeInTheDocument();
    expect(screen.getByText('Auto-resolve not confirmed: check the alert in the console')).toBeInTheDocument();
    expect(screen.getByText('Endpoint agent')).toBeInTheDocument();
    expect(screen.getByText('Other source')).toBeInTheDocument();
    expect(screen.getByText(/“not confirmed” needs a look in Cortex XDR/)).toBeInTheDocument();
  });

  it('auto-resolve can still be switched off when the receipts fail to load', async () => {
    api.getAutoResolveStatus.mockResolvedValue({ ...autoStatus, mode: 'enabled', permission_mode: 'response' });
    api.getAutoResolveReceipts.mockRejectedValue(new Error('Could not load auto-resolve receipts: boom'));
    await open();
    expect(await screen.findByText(/receipts: boom/)).toBeInTheDocument();
    expect(screen.queryByText(/No auto-resolve receipts yet/)).toBeNull();
    await userEvent.click(screen.getByLabelText(/^Disabled/));
    expect(api.setAutoResolveMode).toHaveBeenCalledWith('disabled');
  });

  it('the mode badge stays when the section is closed, and goes when a save may have changed the mode', async () => {
    api.getAutoResolveStatus.mockResolvedValue({ ...autoStatus, mode: 'dry_run' });
    const { rerender } = render(<CortexAutoResolveSection permissionMode="response" revision={0} />);
    const title = screen.getByText('Alert auto-resolution');
    await userEvent.click(title);
    await screen.findByLabelText(/^Dry-run/);
    await userEvent.click(title);
    expect(screen.getByText('Dry-run')).toBeInTheDocument();
    rerender(<CortexAutoResolveSection permissionMode="response" revision={1} />);
    expect(screen.queryByText('Dry-run')).toBeNull();
  });
});
