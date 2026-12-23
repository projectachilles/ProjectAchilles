import { useState, useEffect, useCallback, useRef } from 'react';
import { CheckCircle, Unlink, RefreshCw } from 'lucide-react';
import axios from 'axios';
import { cortexApi } from '@/services/api/cortex';
import { cortexAnalyticsApi } from '@/services/api/cortexAnalytics';
import type { CortexPostureStatus } from '@/services/api/cortexAnalytics';
import type {
  CortexAutoMode,
  CortexKeyType,
  CortexPermissionMode,
  CortexPosturePart,
  CortexProbe,
  CortexSettingsMasked,
  CortexSyncStatus,
} from '@/services/api/cortex';
import { Input } from '@/components/shared/ui/Input';
import { Select } from '@/components/shared/ui/Select';
import { Button } from '@/components/shared/ui/Button';
import { Alert } from '@/components/shared/ui/Alert';
import { Spinner } from '@/components/shared/ui/Spinner';
import { describeReading, partReading } from '@/pages/analytics/components/cortexPostureState';
import { useEdrEsReadiness } from '@/hooks/useEdrEsReadiness';
import { EdrEsReadinessNotice } from './EdrEsReadinessNotice';
import { CortexAutoResolveSection } from './CortexAutoResolveSection';
import { correctCortexApiUrl } from './cortexApiUrl';

const KEY_TYPE_OPTIONS = [
  { value: 'advanced', label: 'Advanced (recommended)' },
  { value: 'standard', label: 'Standard' },
];

const MODE_OPTIONS = [
  { value: 'read_only', label: 'Read-only: extract alerts and posture' },
  { value: 'response', label: 'Response: read + opt-in auto-resolve' },
];

const POSTURE_PARTS: Array<{ key: CortexPosturePart; label: string }> = [
  { key: 'endpoints', label: 'Endpoints' },
  { key: 'profiles', label: 'Prevention profiles' },
  { key: 'prevention_rules', label: 'Disabled prevention rules' },
  { key: 'legacy_exceptions', label: 'Legacy exceptions' },
];

const MODE_WORDS: Record<CortexAutoMode, string> = { disabled: 'off', dry_run: 'in dry run', enabled: 'enabled' };

const fmt = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : 'never');
const errText = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);
const clamp = (raw: string, fallback: number, max: number) => Math.min(Math.max(Math.round(Number(raw)) || fallback, 1), max);

/** How the last read of a part went, with the number stored where it went well. */
function postureText(posture: CortexPostureStatus, key: CortexPosturePart): string {
  const count = posture.parts?.[key]?.count;
  return `${describeReading(partReading(posture, key))}${count != null ? ` ${count.toLocaleString()} stored.` : ''}`;
}

function postureErrorText(err: unknown): string {
  if (axios.isAxiosError(err) && err.response?.status === 403) return "Your role can't read posture.";
  return `Posture could not be loaded: ${errText(err, 'unknown error')}`;
}

interface FormValues {
  apiUrl: string;
  keyId: string;
  keyType: CortexKeyType;
  label: string;
  mode: CortexPermissionMode;
  pollMinutes: string;
  backfillDays: string;
}

const formFrom = (s: CortexSettingsMasked): FormValues => ({
  apiUrl: s.api_url ?? '',
  keyId: s.api_key_id ?? '',
  keyType: s.key_type ?? 'advanced',
  label: s.label ?? '',
  mode: s.permission_mode ?? 'read_only',
  pollMinutes: String(s.poll_interval_minutes ?? 5),
  backfillDays: String(s.backfill_days ?? 30),
});

const NOT_CONFIGURED: CortexSettingsMasked = { configured: false, env_configured: false };

interface TestResult {
  success: boolean;
  message: string;
  alerts?: CortexProbe;
  endpoints?: CortexProbe;
}

interface CortexConfigProps {
  onStatusChange?: (configured: boolean) => void;
}

export function CortexConfig({ onStatusChange }: CortexConfigProps) {
  /** As the server has them; null until they were read. */
  const [saved, setSaved] = useState<CortexSettingsMasked | null>(null);
  const [form, setForm] = useState<FormValues>(formFrom(NOT_CONFIGURED));
  /** Never prefilled, and emptied by a save. */
  const [apiKey, setApiKey] = useState('');
  const [urlNote, setUrlNote] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [showDisconnectConfirm, setShowDisconnectConfirm] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [autoResolveNote, setAutoResolveNote] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<CortexSyncStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  /** As stored by the last posture pass, which is part of a sync only every 6 hours. */
  const [posture, setPosture] = useState<CortexPostureStatus | null>(null);
  const [postureError, setPostureError] = useState<string | null>(null);
  /** A sync runs that is being followed. */
  const [following, setFollowing] = useState(false);
  const [revision, setRevision] = useState(0);

  const configured = saved?.configured ?? false;
  const env = saved?.env_configured ?? false;
  const es = useEdrEsReadiness('cortex', configured);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  /** Number of the newest refresh; an older one, or one after unmount, stops. */
  const refreshes = useRef(0);

  /** Read sync status and posture. A sync that runs is followed until it ends. */
  const refreshStatus = useCallback(async () => {
    const id = ++refreshes.current;
    const isCancelled = () => !mounted.current || refreshes.current !== id;
    const readPosture = async () => {
      try {
        const stored = await cortexAnalyticsApi.getPostureStatus();
        if (isCancelled()) return;
        setPosture(stored);
        setPostureError(null);
      } catch (err) {
        if (!isCancelled()) setPostureError(postureErrorText(err));
      }
    };
    void readPosture();
    try {
      const status = await cortexApi.getSyncStatus();
      if (isCancelled()) return;
      setSyncStatus(status);
      setStatusError(null);
      if (!status.inProgress) return;
      setFollowing(true);
      await cortexApi.waitForSync({ isCancelled, onStatus: setSyncStatus });
      if (!isCancelled()) await readPosture();
    } catch (err) {
      if (!isCancelled()) setStatusError(errText(err, 'Failed to load the sync status'));
    } finally {
      if (!isCancelled()) setFollowing(false);
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const s = await cortexApi.getSettings();
      if (!mounted.current) return;
      setSaved(s);
      setForm(formFrom(s));
      onStatusChange?.(s.configured);
      if (s.configured) void refreshStatus();
    } catch (err) {
      if (mounted.current) setLoadError(errText(err, 'Failed to load Cortex XDR settings'));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [onStatusChange, refreshStatus]);

  useEffect(() => { void load(); }, [load]);

  const edit = (change: Partial<FormValues>) => setForm((f) => ({ ...f, ...change }));
  /** For the fields a connection test depends on. */
  const editConnection = (change: Partial<FormValues>) => {
    edit(change);
    setTestResult(null);
  };

  /** While a test or a save runs, what it was started with must stay what the form shows. */
  const busy = testing || saving;
  const syncRunning = syncing || following;

  const apiUrl = correctCortexApiUrl(form.apiUrl).url;
  const tenantChanged = configured && apiUrl !== saved?.api_url;
  const keyNeeded = configured && !apiKey && (tenantChanged || form.keyId !== saved?.api_key_id);
  const connectionChanged = !configured || tenantChanged || !!apiKey || form.keyId !== saved?.api_key_id || form.keyType !== saved?.key_type;
  const complete = !!apiUrl && !!form.keyId && (configured ? !keyNeeded : !!apiKey);
  const switchesAutoResolveOff = !tenantChanged && saved?.auto_resolve_mode === 'enabled' && form.mode === 'read_only';

  const correctUrl = () => {
    const { url, note } = correctCortexApiUrl(form.apiUrl);
    if (!note) return;
    editConnection({ apiUrl: url });
    setUrlNote(note);
  };

  const connection = () => ({ api_url: apiUrl, api_key_id: form.keyId, api_key: apiKey || undefined, key_type: form.keyType });

  const handleTestConnection = async () => {
    void es.check(); // Elasticsearch side, beside the vendor credential test
    try {
      setTesting(true);
      setTestResult(null);
      setError(null);
      const result = await cortexApi.testConnection(connection());
      setTestResult({
        success: result.success,
        message: result.success ? 'Connected to Cortex XDR' : 'Alerts could not be read',
        alerts: result.alerts,
        endpoints: result.endpoints,
      });
      return result.success;
    } catch (err) {
      setTestResult({ success: false, message: errText(err, 'Connection test failed') });
      return false;
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    try {
      setSaving(true);
      setError(null);
      setSuccessMessage(null);
      setAutoResolveNote(null);
      // Without a change of the connection there is nothing to test: an expired
      // key must not keep anyone from going back to read-only.
      if (connectionChanged && !testResult?.success && !(await handleTestConnection())) return;

      const result = await cortexApi.saveSettings({
        ...connection(),
        label: form.label.trim(),
        permission_mode: form.mode,
        poll_interval_minutes: clamp(form.pollMinutes, 5, 1440),
        backfill_days: clamp(form.backfillDays, 30, 90),
      });
      setApiKey('');
      setUrlNote(null);

      // Read back: only the server knows which auto-resolve mode the tenant has now.
      const now = await cortexApi.getSettings().catch(() => null);
      if (now?.configured) {
        setSaved(now);
        setForm(formFrom(now));
        const mode = now.auto_resolve_mode ?? 'disabled';
        if (tenantChanged) {
          setAutoResolveNote(mode === 'disabled'
            ? 'Auto-resolve is off for this tenant.'
            : `Auto-resolve is ${MODE_WORDS[mode]} for this tenant, as chosen earlier.`);
        } else if (switchesAutoResolveOff && mode === 'disabled') {
          setAutoResolveNote('Auto-resolve was switched off.');
        }
      } else {
        setSaved({
          configured: true, env_configured: false, api_url: apiUrl, api_key_id: form.keyId, api_key_set: true,
          key_type: form.keyType, permission_mode: form.mode,
          auto_resolve_mode: tenantChanged || switchesAutoResolveOff ? undefined : saved?.auto_resolve_mode,
        });
      }
      setRevision((r) => r + 1);
      es.fromSave(result?.elasticsearch);
      // A key that can't write gets the red notice instead of a success message.
      if (result?.elasticsearch?.status !== 'not_ready') setSuccessMessage('Cortex XDR settings saved. Alert sync started.');
      onStatusChange?.(true);
      if (tenantChanged) {
        // What is shown is of the tenant before.
        setSyncStatus(null);
        setStatusError(null);
        setPosture(null);
        setPostureError(null);
      }
      void refreshStatus(); // the server has started a sync by now
    } catch (err) {
      setError(errText(err, 'Failed to save settings'));
    } finally {
      setSaving(false);
    }
  };

  const handleSyncNow = async (reset: boolean) => {
    try {
      setSyncing(true);
      setSyncError(null);
      const started = await cortexApi.triggerSync(reset);
      if (!started.started && reset) setSyncError('A sync is already running; the re-backfill was not started. Try again when it finishes.');
      if (mounted.current) void refreshStatus();
    } catch (err) {
      if (mounted.current) setSyncError(errText(err, 'Sync failed'));
    } finally {
      if (mounted.current) setSyncing(false);
    }
  };

  const handleDisconnect = async () => {
    try {
      setDisconnecting(true);
      setDisconnectError(null);
      await cortexApi.deleteSettings();
      setSaved(NOT_CONFIGURED);
      setForm(formFrom(NOT_CONFIGURED));
      setApiKey('');
      setUrlNote(null);
      setTestResult(null);
      setError(null);
      setSyncError(null);
      setSuccessMessage(null);
      setAutoResolveNote(null);
      setShowDisconnectConfirm(false);
      refreshes.current++;
      setFollowing(false);
      setSyncStatus(null);
      setStatusError(null);
      setPosture(null);
      setPostureError(null);
      onStatusChange?.(false);
    } catch (err) {
      setDisconnectError(errText(err, 'Failed to disconnect'));
    } finally {
      setDisconnecting(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-8">
        <Spinner size="md" />
      </div>
    );
  }

  // Without the settings an empty form would read as "not configured".
  if (loadError || !saved) {
    return (
      <div className="space-y-4">
        <Alert variant="destructive" title="Cortex XDR settings could not be loaded">{loadError}</Alert>
        <Button variant="outline" onClick={() => void load()}><RefreshCw className="w-4 h-4" /> Try again</Button>
      </div>
    );
  }

  // Until a running sync ends, the last result may be of the tenant before.
  const posturePassError = syncRunning || syncStatus?.inProgress ? undefined : syncStatus?.lastSyncResult?.posture?.error;

  return (
    <div className="space-y-6">
      <Alert variant="warning">
        This integration is built from Palo Alto's public documentation and not yet validated on a live tenant. Check its first
        results against your Cortex XDR console.
      </Alert>

      {env && (
        <Alert variant="default" title="Environment variable configuration detected">
          Cortex XDR is configured with CORTEX_* environment variables on the server. Change or remove them there; the
          auto-resolve mode is set below.
        </Alert>
      )}

      {successMessage && <Alert variant="success">{successMessage}</Alert>}
      {autoResolveNote && <Alert variant="default">{autoResolveNote}</Alert>}

      <EdrEsReadinessNotice readiness={es.readiness} configured={configured} fromTest={es.fromTest} />

      <div>
        <Input
          id="cortex-api-url"
          label="API URL"
          placeholder="https://api-<tenant>.xdr.<region>.paloaltonetworks.com"
          value={form.apiUrl}
          disabled={env || busy}
          onChange={(e) => { editConnection({ apiUrl: e.target.value.trim() }); setUrlNote(null); }}
          onBlur={correctUrl}
          helperText={env ? undefined : 'In Cortex XDR, the API Keys page of the settings shows it. An address copied from the console is corrected here.'}
        />
        {/* Always there: only a change of its text is announced. */}
        <p role="status" className={`text-xs text-warning ${urlNote ? 'mt-1.5' : ''}`}>{urlNote}</p>
      </div>
      {tenantChanged && (
        <Alert variant="default">
          Auto-resolve is chosen per tenant: it is off for a new one until you switch it on below.
        </Alert>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <Input
          id="cortex-api-key-id"
          label="API key ID"
          placeholder="The number in the ID column"
          value={form.keyId}
          disabled={env || busy}
          onChange={(e) => editConnection({ keyId: e.target.value.trim() })}
        />
        <Select
          id="cortex-key-type"
          label="Key type"
          value={form.keyType}
          disabled={env || busy}
          onChange={(e) => editConnection({ keyType: e.target.value as CortexKeyType })}
          options={KEY_TYPE_OPTIONS}
        />
      </div>
      <Input
        id="cortex-api-key"
        label="API key"
        type="password"
        autoComplete="off"
        placeholder={env ? 'Set on the server' : keyNeeded ? 'API key for the new URL or key ID' : configured ? 'Leave blank to keep the saved key' : 'API key'}
        value={apiKey}
        disabled={env || busy}
        onChange={(e) => { setApiKey(e.target.value.trim()); setTestResult(null); }}
        helperText={env ? undefined : `${configured ? 'A key is saved. ' : ''}Stored encrypted (AES-256-GCM); never shown again or logged.`}
      />
      {keyNeeded && (
        <Alert variant="warning">
          Enter the API key: the saved key is only used with the saved URL and key ID.
        </Alert>
      )}
      <Input
        id="cortex-label"
        label="Label (optional)"
        placeholder="e.g. Production tenant"
        maxLength={120}
        value={form.label}
        disabled={env || busy}
        onChange={(e) => edit({ label: e.target.value })}
      />

      <Select
        id="cortex-permission-mode"
        label="Permission mode"
        value={form.mode}
        disabled={env || busy}
        onChange={(e) => edit({ mode: e.target.value as CortexPermissionMode })}
        options={MODE_OPTIONS}
      />
      <p className="text-xs text-muted-foreground -mt-4">
        {form.mode === 'read_only'
          ? 'Cortex XDR is only read. Every change is blocked on the server.'
          : 'Allows the opt-in auto-resolve below to close alerts of tests in Cortex XDR. It is off by default.'}
      </p>
      {switchesAutoResolveOff && (
        <Alert variant="warning">
          Auto-resolve is enabled. Saving this switches auto-resolve off, and it stays off when you return to Response mode.
        </Alert>
      )}

      <div className="grid grid-cols-2 gap-4">
        <Input
          id="cortex-poll-interval"
          label="Polling interval (minutes)"
          type="number"
          min={1}
          max={1440}
          value={form.pollMinutes}
          disabled={env || busy}
          onChange={(e) => edit({ pollMinutes: e.target.value })}
        />
        <Input
          id="cortex-backfill-days"
          label="Initial backfill (days)"
          type="number"
          min={1}
          max={90}
          value={form.backfillDays}
          disabled={env || busy}
          onChange={(e) => edit({ backfillDays: e.target.value })}
          helperText="Max 90"
        />
      </div>

      <div className="rounded-lg bg-raised/50 p-4 text-sm text-muted-foreground space-y-2">
        <p className="font-medium text-card-foreground">Which API key</p>
        <ul className="list-disc space-y-1 pl-5">
          <li><span className="font-medium">Read-only:</span> a key with the Viewer role.</li>
          <li><span className="font-medium">Response:</span> a second key, whose role may also change alerts.</li>
          <li>A key can have an expiry date. Replace the key before then, or the sync stops.</li>
        </ul>
      </div>

      {testResult && (
        <Alert variant={testResult.success ? 'success' : 'destructive'}>
          <p>{testResult.message}</p>
          {testResult.alerts && testResult.endpoints && (
            <dl className="mt-2 space-y-1">
              {([['Alerts', testResult.alerts], ['Endpoints', testResult.endpoints]] as const).map(([name, probe]) => (
                <div key={name} className={`sm:flex sm:gap-3 ${probe.ok ? '' : 'text-danger'}`}>
                  <dt className="shrink-0 sm:w-28">{name}: {probe.ok ? 'read' : 'failed'}</dt>
                  <dd className="min-w-0 [overflow-wrap:anywhere]">{probe.detail}</dd>
                </div>
              ))}
            </dl>
          )}
        </Alert>
      )}
      {error && <Alert variant="destructive">{error}</Alert>}

      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={handleTestConnection} disabled={!complete || busy}>
          {testing ? <><Spinner size="sm" /> Testing...</> : <><CheckCircle className="w-4 h-4" /> Test Connection</>}
        </Button>
        {!env && (
          <Button onClick={handleSave} disabled={!complete || busy}>
            {saving ? <><Spinner size="sm" /> {configured ? 'Updating...' : 'Saving...'}</> : configured ? 'Update Settings' : 'Save Settings'}
          </Button>
        )}
      </div>

      {configured && (
        <div className="border-t border-border pt-4 space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium text-foreground">Alert sync</p>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" onClick={() => handleSyncNow(false)} disabled={syncRunning}>
                {syncRunning ? <Spinner size="sm" /> : <RefreshCw className="w-4 h-4" />} Sync now
              </Button>
              <Button variant="ghost" size="sm" onClick={() => handleSyncNow(true)} disabled={syncRunning} title="Forget what was read and run the initial backfill again">
                Re-backfill
              </Button>
            </div>
          </div>
          {syncError && <Alert variant="destructive">{syncError}</Alert>}
          {statusError && <Alert variant="destructive">Sync status could not be loaded: {statusError}</Alert>}
          {syncStatus && (
            <>
              <div className="text-xs text-muted-foreground space-y-1">
                <p>Alerts read up to: {fmt(syncStatus.lastAlertSync)}</p>
                <p>Last attempt: {fmt(syncStatus.lastAttemptAt)}{syncStatus.inProgress ? ' (running…)' : ''}</p>
                {syncStatus.skippedAlerts > 0 && (
                  <p>{syncStatus.skippedAlerts} alert(s) skipped in the last sync: they name no endpoint, which is normal for firewall and identity alerts.</p>
                )}
                {syncStatus.late_alerts_limited && (
                  <p>This tenant can't be searched by arrival time: an alert that arrives more than 14 days after it was created is missed.</p>
                )}
              </div>
              {syncStatus.lastError && <Alert variant="destructive">{syncStatus.lastError.stage}: {syncStatus.lastError.message}</Alert>}
              {syncStatus.duplicateAlerts > 0 && (
                <Alert variant="warning">
                  {syncStatus.duplicateAlerts} alert(s) came twice in the read of {fmt(syncStatus.duplicateAlertsAt)}, so another may
                  be missing. Re-backfill reads them all again.
                </Alert>
              )}
            </>
          )}
          {posturePassError && <Alert variant="destructive">Last posture pass: {posturePassError}</Alert>}
          {(posture || postureError) && (
            <div className="text-xs text-muted-foreground">
              <p className="mb-1 font-medium text-foreground">Posture</p>
              {postureError ? <p>{postureError}</p> : posture?.parts ? (
                <dl className="space-y-1">
                  {POSTURE_PARTS.map(({ key, label }) => (
                    <div key={key} className="sm:flex sm:gap-3">
                      <dt className="shrink-0 sm:w-44">{label}</dt>
                      <dd className="min-w-0 text-foreground [overflow-wrap:anywhere]">{postureText(posture, key)}</dd>
                    </div>
                  ))}
                </dl>
              ) : <p>{describeReading({ state: 'not_read' })}</p>}
            </div>
          )}
        </div>
      )}

      {configured && (
        <CortexAutoResolveSection
          permissionMode={saved.permission_mode ?? 'read_only'}
          revision={revision}
          onModeChange={(mode) => setSaved((s) => s && { ...s, auto_resolve_mode: mode })}
        />
      )}

      {configured && !env && (
        <div className="border-t border-border pt-4 space-y-3">
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="text-sm font-medium text-destructive">Disconnect Integration</p>
              <p className="text-xs text-muted-foreground">Remove the stored credentials. Cortex XDR data in Elasticsearch is kept.</p>
            </div>
            {!showDisconnectConfirm ? (
              <Button variant="outline" size="sm" className="text-destructive border-destructive/30 hover:bg-destructive/10" disabled={saving} onClick={() => setShowDisconnectConfirm(true)}>
                <Unlink className="w-4 h-4" />
                Disconnect
              </Button>
            ) : (
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" onClick={() => setShowDisconnectConfirm(false)} disabled={disconnecting}>Cancel</Button>
                <Button variant="destructive" size="sm" onClick={handleDisconnect} disabled={disconnecting || saving}>
                  {disconnecting ? <><Spinner size="sm" /> Disconnecting...</> : 'Confirm Disconnect'}
                </Button>
              </div>
            )}
          </div>
          {disconnectError && <Alert variant="destructive">{disconnectError}</Alert>}
        </div>
      )}
    </div>
  );
}
