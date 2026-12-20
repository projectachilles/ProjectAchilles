import { useCallback, useEffect, useState } from 'react';
import { CheckCircle, Eye, Unlink } from 'lucide-react';
import { runReadingsApi, RUN_READINGS_DEFAULT_MODEL } from '@/services/api/runReadings';
import type { RunReadingsPreview, RunReadingsSettings, RunReadingsStatus, RunReadingsTestResult } from '@/services/api/runReadings';
import { Input } from '@/components/shared/ui/Input';
import { Button } from '@/components/shared/ui/Button';
import { Alert } from '@/components/shared/ui/Alert';
import { Spinner } from '@/components/shared/ui/Spinner';

const fmt = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : 'never');
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const errorText = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

const PREVIEW_UNAVAILABLE: Record<Exclude<RunReadingsPreview, { available: true }>['reason'], string> = {
  no_run: 'No finished attack-test run yet. Run a test, then look again.',
  not_readable: 'The newest finished run is not one a reading weighs.',
  evidence_unavailable: 'The evidence of the newest run could not be read from Elasticsearch. Try again in a moment.',
};

interface RunReadingsConfigProps {
  onStatusChange?: (enabled: boolean) => void;
}

/**
 * Settings card for run readings: the model that reads the evidence of each
 * finished attack-test run. The settings are one per deployment. The key is
 * write-only: the console learns only whether one is set.
 */
export function RunReadingsConfig({ onStatusChange }: RunReadingsConfigProps) {
  const [loading, setLoading] = useState(true);
  const [configured, setConfigured] = useState(false);
  const [envConfigured, setEnvConfigured] = useState(false);
  const [keySet, setKeySet] = useState(false);
  const [savedSection, setSavedSection] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [model, setModel] = useState(RUN_READINGS_DEFAULT_MODEL);
  const [apiKey, setApiKey] = useState('');
  const [batch, setBatch] = useState(true);
  const [dailyLimit, setDailyLimit] = useState('300');
  const [review, setReview] = useState(false);

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<RunReadingsTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [status, setStatus] = useState<RunReadingsStatus | null>(null);
  const [preview, setPreview] = useState<RunReadingsPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [showDisconnectConfirm, setShowDisconnectConfirm] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  const loadStatus = useCallback(() => {
    runReadingsApi.getStatus().then(setStatus).catch(() => setStatus(null));
  }, []);

  const show = useCallback((s: RunReadingsSettings) => {
    setConfigured(s.configured);
    setEnvConfigured(s.env_configured);
    setKeySet(s.api_key_set);
    setSavedSection(s.saved_section);
    setEnabled(s.enabled);
    setModel(s.model);
    setBatch(s.batch);
    setDailyLimit(String(s.daily_limit));
    setReview(s.review);
    onStatusChange?.(s.enabled && s.configured);
    if (s.configured) loadStatus();
    else setStatus(null);
  }, [onStatusChange, loadStatus]);

  useEffect(() => {
    let cancelled = false;
    runReadingsApi.getSettings().then((s) => { if (!cancelled) show(s); }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [show]);

  const limit = Number(dailyLimit);
  const limitValid = Number.isInteger(limit) && limit >= 1 && limit <= 5000;
  const hasKey = keySet || apiKey.length > 0;
  const canSave = !envConfigured && hasKey && limitValid && model.trim().length > 0;

  const handleTest = async () => {
    setTesting(true);
    setError(null);
    setTestResult(null);
    try {
      setTestResult(await runReadingsApi.testKey({ api_key: apiKey || undefined, model: model.trim() || undefined }));
    } catch (err) {
      setError(errorText(err, 'The key could not be tested'));
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setSuccessMessage(null);
    try {
      const { settings } = await runReadingsApi.saveSettings({
        enabled, model: model.trim(), api_key: apiKey || undefined, batch, daily_limit: limit, review,
      });
      setApiKey('');
      show(settings);
      setSuccessMessage(settings.enabled
        ? 'Saved. Runs that finish from now on are read about 15 minutes after they finish.'
        : 'Saved. Readings are off: nothing is sent.');
    } catch (err) {
      setError(errorText(err, 'The settings could not be saved'));
    } finally {
      setSaving(false);
    }
  };

  const handlePreview = async () => {
    setPreviewing(true);
    setError(null);
    try {
      setPreview(await runReadingsApi.getPreview());
    } catch (err) {
      setError(errorText(err, 'The preview could not be loaded'));
    } finally {
      setPreviewing(false);
    }
  };

  const handleDisconnect = async () => {
    setDisconnecting(true);
    setError(null);
    try {
      await runReadingsApi.deleteSettings();
      setApiKey('');
      setTestResult(null);
      setShowDisconnectConfirm(false);
      // Read again: with the key in the environment, readings go on from there.
      show(await runReadingsApi.getSettings());
      setSuccessMessage(envConfigured
        ? 'The key saved here was removed. Readings are still set through the environment variables.'
        : 'The key was removed. Readings already made are kept.');
    } catch (err) {
      setError(errorText(err, 'The key could not be removed'));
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

  const day = status?.last_24h;

  return (
    <div className="space-y-6">
      <div className="space-y-2 text-sm text-muted-foreground">
        <p>
          A model reads the evidence of each finished attack-test run (the test's output, its stage results and the
          EDR's alerts on the host) and writes down what happened.
        </p>
        <p>
          The verdict by rule stays the measurement. A reading never changes a result or the Defense Score. Its
          explanation is shown beside the verdict in a run's detail (Tasks, Analytics, a campaign run's cell), marked
          as written by a model.
        </p>
      </div>

      {envConfigured && (
        <Alert variant="default">
          <div>
            <p className="font-medium">Set through environment variables</p>
            <p className="text-sm text-muted-foreground mt-1">
              Run readings are configured with RUN_READINGS_API_KEY and the other RUN_READINGS_* variables, which come
              before anything saved here. Change them there; this card is read-only.
            </p>
          </div>
        </Alert>
      )}

      {successMessage && <Alert variant="success">{successMessage}</Alert>}

      <div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={enabled}
            disabled={envConfigured || !hasKey}
            onChange={(e) => setEnabled(e.target.checked)}
            className="rounded border-border"
          />
          Read finished attack-test runs
        </label>
        <p className="mt-1 text-xs text-muted-foreground">
          {hasKey
            ? 'Off by default. Only runs that finish after you switch this on are read, each at most 5 times. Cyber-hygiene bundles are never read.'
            : 'Enter an API key first.'}
        </p>
      </div>

      <div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={review}
            disabled={envConfigured || !hasKey}
            onChange={(e) => setReview(e.target.checked)}
            className="rounded border-border"
          />
          Show proposals to reviewers
        </label>
        <p className="mt-1 text-xs text-muted-foreground">
          Off by default. A reading can propose that a run deserves another verdict than the rules gave. With this
          on, administrators and operators see those proposals, with the evidence the model was sent, under
          Analytics → Proposals, and record whether each is right. A judgment changes no verdict and no score.
        </p>
      </div>

      <div className="text-sm">
        <span className="text-muted-foreground">Provider: </span>Claude API (Anthropic)
      </div>

      <Input
        label="API key"
        type="password"
        autoComplete="off"
        placeholder={keySet ? 'Leave blank to keep current' : 'Claude API key'}
        value={apiKey}
        disabled={envConfigured}
        onChange={(e) => { setApiKey(e.target.value.trim()); setTestResult(null); }}
        helperText={keySet
          ? 'A key is set. Stored encrypted (AES-256-GCM); never shown again or logged.'
          : 'Stored encrypted (AES-256-GCM); never shown again or logged. Usage is billed to the key’s organization.'}
      />

      <Input
        label="Model"
        value={model}
        disabled={envConfigured}
        onChange={(e) => { setModel(e.target.value.trim()); setTestResult(null); }}
        helperText={`Readings were measured with ${RUN_READINGS_DEFAULT_MODEL}. Another model has not been measured. Changing the model reads the runs being watched again.`}
      />

      <div className="grid grid-cols-2 gap-4">
        <Input
          label="Most readings in 24 hours"
          type="number"
          min={1}
          max={5000}
          value={dailyLimit}
          disabled={envConfigured}
          onChange={(e) => setDailyLimit(e.target.value)}
          error={limitValid ? undefined : 'A whole number from 1 to 5000'}
          helperText="A run is read again when its evidence changes; each reading counts."
        />
        <div className="pt-6">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={batch}
              disabled={envConfigured}
              onChange={(e) => setBatch(e.target.checked)}
              className="rounded border-border"
            />
            Send in batches
          </label>
          <p className="mt-1 text-xs text-muted-foreground">Half the price. A reading usually arrives within the hour.</p>
        </div>
      </div>

      <div className="border-t border-border pt-4 space-y-3">
        <p className="text-sm font-medium text-foreground">What is sent</p>
        <div className="text-xs text-muted-foreground space-y-1">
          <p>
            For each run: the test's name, category and techniques, the host's operating system, the task's status
            and error, each stage's name, description, exit code and what it reported, the start and the end of the
            test's output, the end of its error output, and the verdict by rule with its reason.
          </p>
          <p>
            For up to 25 EDR alerts on the host around the run: the title, part of the description, source, severity,
            category, techniques, times, the action the EDR recorded, host names, and up to 12 evidence items each
            (file name, path, the program that started it, verdict, action).
          </p>
          <p>
            Before sending, host names, domains, user names, tenant ids and email addresses are replaced with stand-ins
            (HOST-1, USER-1). The list of real names stays on this server. IP addresses, and a name that appears only
            inside free text (an alert's description, the test's output), are sent as they are.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={handlePreview} disabled={previewing}>
          {previewing ? <Spinner size="sm" /> : <Eye className="w-4 h-4" />} Show what would be sent for the newest run
        </Button>
        {preview && !preview.available && <Alert variant="default">{PREVIEW_UNAVAILABLE[preview.reason]}</Alert>}
        {preview?.available && (
          <div className="space-y-2">
            <p className="text-xs text-muted-foreground">
              {preview.run.test_name || 'Run'} · finished {fmt(preview.run.completed_at ? `${preview.run.completed_at.replace(' ', 'T')}Z` : null)}
              {' · '}{count(preview.names_replaced, 'name')} replaced · nothing was sent
            </p>
            <details className="rounded border border-border">
              <summary className="cursor-pointer px-3 py-2 text-sm">Instructions (the same for every run)</summary>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words border-t border-border p-3 text-xs">{preview.instructions}</pre>
            </details>
            <details className="rounded border border-border" open>
              <summary className="cursor-pointer px-3 py-2 text-sm">Evidence of this run</summary>
              <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words border-t border-border p-3 text-xs" data-testid="reading-preview-evidence">{preview.evidence}</pre>
            </details>
          </div>
        )}
      </div>

      {testResult && (
        <Alert variant={testResult.success ? 'success' : 'destructive'}>
          {testResult.success ? `The key works and the provider has ${testResult.model}. No reading was asked for.` : testResult.error}
        </Alert>
      )}
      {error && <Alert variant="destructive">{error}</Alert>}

      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={handleTest} disabled={!hasKey || testing}>
          {testing ? <><Spinner size="sm" /> Testing...</> : <><CheckCircle className="w-4 h-4" /> Test key</>}
        </Button>
        <Button onClick={handleSave} disabled={!canSave || saving}>
          {saving ? <><Spinner size="sm" /> Saving...</> : configured ? 'Update Settings' : 'Save Settings'}
        </Button>
      </div>

      {configured && status && day && (
        <div className="border-t border-border pt-4 space-y-2">
          <p className="text-sm font-medium text-foreground">Last 24 hours</p>
          <div className="text-xs text-muted-foreground space-y-1">
            <p>
              {count(day.read, 'reading')} · {day.refused.toLocaleString()} refused · {day.failed.toLocaleString()} failed
              {' · '}{day.in_batches.toLocaleString()} waiting in a batch · {count(day.watched, 'run')} watched for new evidence
            </p>
            <p>
              Tokens: {day.input_tokens.toLocaleString()} in, {day.output_tokens.toLocaleString()} out
              {day.cache_read_tokens > 0 ? `, ${day.cache_read_tokens.toLocaleString()} read from cache` : ''} · limit {status.daily_limit.toLocaleString()} readings
            </p>
            <p>Last pass: {fmt(status.last_pass_at)}</p>
          </div>
          {status.last_error && <Alert variant="destructive">{status.last_error}</Alert>}
        </div>
      )}

      {(envConfigured ? savedSection : configured) && (
        <div className="border-t border-border pt-4 mt-2">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm font-medium text-destructive">{envConfigured ? 'Remove the key saved here' : 'Remove the key'}</p>
              <p className="text-xs text-muted-foreground">
                {envConfigured
                  ? 'A key saved on this card earlier is on file. It is not used while the environment variables are set, and would be used again if they were removed.'
                  : 'Stops readings and removes the stored key. Readings already made are kept. A batch already sent is still answered and billed by the provider.'}
              </p>
            </div>
            {!showDisconnectConfirm ? (
              <Button variant="outline" size="sm" className="text-destructive border-destructive/30 hover:bg-destructive/10" onClick={() => setShowDisconnectConfirm(true)}>
                <Unlink className="w-4 h-4" />
                Remove
              </Button>
            ) : (
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" onClick={() => setShowDisconnectConfirm(false)} disabled={disconnecting}>Cancel</Button>
                <Button variant="destructive" size="sm" onClick={handleDisconnect} disabled={disconnecting}>
                  {disconnecting ? <><Spinner size="sm" /> Removing...</> : 'Confirm'}
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
