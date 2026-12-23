// Cortex XDR alert sync: polls the Alerts API on a configurable interval,
// normalizes the alerts and upserts them into achilles-cortex.
//
//  - First run: backfill `backfill_days`. Afterwards: incremental from the
//    stored checkpoint, with an overlap.
//  - Alerts are fetched by the time they reached Cortex
//    (`server_creation_time`), so one from a host that was offline for days is
//    not missed. A tenant that refuses that field is read by `creation_time`.
//  - The API has no "changed since" filter, so recent alerts are re-read once
//    an hour: a late action or status change arrives that way.
//
// Everything a run learns (checkpoint, time field, API version, sync version)
// is stored together, and only after a clean read. A run that fails anywhere
// leaves the stored state as it was, and the next one reads the same range
// again; documents are keyed by tenant and alert id, so reading twice is harmless.

import type { Client } from '@elastic/elasticsearch';
import { acceptedWindow, CortexClient } from './cortex-client.js';
import type { CortexAlertReader, CortexWindow } from './cortex-client.js';
import { CORTEX_DEFAULT_BACKFILL_DAYS, CORTEX_DEFAULT_POLL_INTERVAL_MINUTES, CORTEX_MAX_BACKFILL_DAYS } from './defaults.js';
import { CortexAutoResolveService } from './auto-resolve.service.js';
import { CortexEnrichmentService } from './enrichment.service.js';
import { CORTEX_INDEX, ensureCortexIndex } from './index-management.js';
import { cortexAlertId, cortexDocId, cortexTenantKey, KNOWN_ACTIONS, transformCortexAlert } from './normalize.js';
import type { CortexAlertDoc, StoredCortexAlertDoc } from './normalize.js';
import { CORTEX_POSTURE_INTERVAL_MS, CortexPostureService } from './posture.service.js';
import { IntegrationsSettingsService } from '../integrations/settings.js';
import { SettingsService } from '../analytics/settings.js';
import { createEsClient } from '../analytics/client.js';
import { runAgentKillReconciliation, failedAgentKillPass } from '../edr/agent-kill-reconcile.service.js';
import { runLaunchBlockReconciliation, failedLaunchBlockPass } from '../edr/launch-block-reconcile.service.js';
import { describeError } from '../shared/networkError.js';
import type { AutoResolveMode, AutoResolvePassResult, EnrichmentPassResult } from '../../types/edr.js';
import type {
  CortexAlertSyncResult,
  CortexCredentials,
  CortexPosturePassResult,
  CortexRawAlert,
  CortexSyncResult,
  CortexSyncState,
  CortexSyncStatus,
} from '../../types/cortex.js';

/**
 * Raise when the alert document changes: every stored alert is then read again.
 * A new CORTEX_RULE_REVISION (defaults.ts) always needs a new version here too.
 */
// 2: alerts carry `tenant`.
export const CORTEX_SYNC_VERSION = 2;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Read this much before the checkpoint again, for clock differences and late writes. */
const OVERLAP_MS = 30 * MINUTE_MS;
const REREAD_EVERY_MS = HOUR_MS;
const REREAD_RANGE_MS = 72 * HOUR_MS;
const LONG_REREAD_EVERY_MS = DAY_MS;
const LONG_REREAD_RANGE_MS = 14 * DAY_MS;

/** `total_count` stops at 9,999, so a count this high may hide alerts. */
const TOTAL_CAP = 9_900;
const MIN_SPLIT_MS = MINUTE_MS;

/** After a posture pass in which every part failed: a tenant that hangs would hold the sync for minutes at every poll. */
const POSTURE_RETRY_MS = HOUR_MS;

const MAX_LISTED_ERRORS = 20;

/**
 * Read every alert of a window, page by page. A window with more alerts than
 * the API can count is split in half, earlier half first; the halves share an
 * instant so that nothing falls between them. An alert can reach `onPage` twice.
 * `duplicates` counts the alerts sent again within one window: a list that
 * shifts between two pages repeats some and may leave others out.
 */
export async function fetchWindow(
  client: CortexAlertReader,
  q: CortexWindow,
  onPage: (alerts: CortexRawAlert[]) => Promise<void>,
): Promise<{ fetched: number; duplicates: number }> {
  let fetched = 0;
  let duplicates = 0;
  const seen = new Set<string>();
  while (true) {
    const page = await client.searchAlerts({ from: q.from, to: q.to, field: q.field, offset: fetched }, q.api);
    if (page.total >= TOTAL_CAP) {
      if (q.to - q.from <= MIN_SPLIT_MS) throw new Error('Too many alerts in one minute to read completely');
      const middle = Math.floor((q.from + q.to) / 2);
      const earlier = await fetchWindow(client, { ...q, to: middle }, onPage);
      const later = await fetchWindow(client, { ...q, from: middle }, onPage);
      return {
        fetched: fetched + earlier.fetched + later.fetched,
        duplicates: duplicates + earlier.duplicates + later.duplicates,
      };
    }
    if (page.alerts.length > 0) await onPage(page.alerts);
    for (const alert of page.alerts) {
      const id = cortexAlertId(alert);
      if (id === undefined) continue;
      if (seen.has(id)) duplicates++;
      seen.add(id);
    }
    fetched += page.alerts.length;
    if (fetched >= page.total) return { fetched, duplicates };
    if (page.alerts.length === 0) throw new Error(`Cortex XDR sent an empty page before the end of the list (${fetched} of ${page.total} alerts)`);
  }
}

/** True when `every` has passed since `last`, or `last` is missing, unreadable or in the future. */
function due(last: string | undefined, every: number, now: number): boolean {
  const age = now - Date.parse(last ?? '');
  return !(age >= 0 && age < every);
}

/** No read goes further back than this, except to an older checkpoint. */
const earliest = (now: number): number => now - CORTEX_MAX_BACKFILL_DAYS * DAY_MS;

/**
 * Where a re-read starts: `range` before the last one, not before now, so that
 * an outage in between leaves out nothing that changed meanwhile.
 */
function rereadFrom(last: string | undefined, range: number, now: number): number {
  const since = Date.parse(last ?? '');
  return Math.max((Number.isNaN(since) ? now : Math.min(since, now)) - range, earliest(now));
}

/** Action values already warned about in this process. */
const warnedActions = new Set<string>();

function warnUnknownAction(action: string | null): void {
  if (!action || KNOWN_ACTIONS.has(action) || warnedActions.has(action)) return;
  warnedActions.add(action);
  console.warn(`[Cortex] unknown alert action ${JSON.stringify(action.slice(0, 100))}: read as detected, not prevented`);
}

export class CortexSyncService {
  private run: Pick<CortexSyncStatus, 'lastSyncResult' | 'lastAttemptAt' | 'lastError' | 'inProgress'> = {
    lastSyncResult: null,
    lastAttemptAt: null,
    lastError: null,
    inProgress: false,
  };

  /** The tenant (API URL) the last result and error in `run` are of; null when none was configured. */
  private runApiUrl: string | null = null;

  /** Counts resetCheckpoints() calls, so a run notices one made while it was reading. */
  private resets = 0;

  /** The last posture pass, when every part of it failed. */
  private failedPosture: { apiUrl: string; at: string } | null = null;

  private settingsService(): IntegrationsSettingsService {
    return new IntegrationsSettingsService();
  }

  private getEsClient(): Client {
    const settings = new SettingsService().getSettings();
    if (!settings.configured) throw new Error('Elasticsearch is not configured');
    return createEsClient(settings);
  }

  /**
   * The stored state, or nothing when it belongs to another tenant: env
   * credentials can change without passing through saveCortexSettings, which
   * clears it.
   */
  private tenantState(): CortexSyncState {
    const svc = this.settingsService();
    const state = svc.getCortexSyncState();
    const apiUrl = svc.getCortexCredentials()?.api_url;
    return apiUrl && state.synced_api_url === apiUrl ? state : {};
  }

  /** Whether every stored alert was read by this version, so results may be judged from them. */
  private alertsAreCurrent(): boolean {
    return this.tenantState().sync_version === CORTEX_SYNC_VERSION;
  }

  /** Whether the configured credentials, permission mode included, are still these. */
  private credentialsAre(creds: CortexCredentials): boolean {
    const now = this.settingsService().getCortexCredentials();
    return now !== null
      && now.api_url === creds.api_url
      && now.api_key_id === creds.api_key_id
      && now.api_key === creds.api_key
      && now.key_type === creds.key_type
      && now.permission_mode === creds.permission_mode;
  }

  /** Store what a run learned about a tenant. */
  private saveState(apiUrl: string, learned: CortexSyncState): void {
    const svc = this.settingsService();
    // Saving merges, so nothing of another tenant's state may be left.
    if (svc.getCortexSyncState().synced_api_url !== apiUrl) svc.resetCortexSyncState();
    svc.saveCortexSyncState({ ...learned, synced_api_url: apiUrl });
  }

  /** True when the configured polling interval has elapsed since the last attempt. */
  isDue(now = Date.now()): boolean {
    if (this.run.inProgress) return false;
    const settings = this.settingsService().getCortexSettings();
    if (!settings?.configured) return false;
    if (!this.run.lastAttemptAt) return true;
    const intervalMs = Math.max(1, settings.poll_interval_minutes ?? CORTEX_DEFAULT_POLL_INTERVAL_MINUTES) * MINUTE_MS;
    return now - Date.parse(this.run.lastAttemptAt) >= intervalMs;
  }

  /** Read the alerts, then judge results from them. A call during a run returns at once. */
  async syncAll(): Promise<CortexSyncResult> {
    const timestamp = new Date().toISOString();
    if (this.run.inProgress) return { timestamp };
    this.run.inProgress = true;
    this.run.lastAttemptAt = timestamp;
    const resetsBefore = this.resets;
    try {
      const svc = this.settingsService();
      const settings = svc.getCortexSettings();
      const creds = svc.getCortexCredentials();
      const apiUrl = creds?.api_url ?? null;
      if (this.runApiUrl !== apiUrl) {
        this.runApiUrl = apiUrl;
        this.run.lastSyncResult = null;
        this.run.lastError = null;
      }
      if (!settings || !creds) throw new Error('Cortex XDR integration is not configured');

      const client = new CortexClient(creds);
      const es = this.getEsClient();
      await ensureCortexIndex();

      const { result: alerts, learned } = await this.syncAlerts(client, es, creds.api_url, settings.backfill_days, this.tenantState());
      const result: CortexSyncResult = { timestamp, alerts };
      this.run.lastSyncResult = result;

      // The tenant was changed (or disconnected) while this run read the old
      // one: storing its checkpoint would skip the new tenant's backfill.
      if (svc.getCortexCredentials()?.api_url !== creds.api_url) {
        console.log('[Cortex] API URL changed during the sync: checkpoint discarded, re-syncing');
        this.run.lastAttemptAt = null; // isDue() → true on the next tick
        result.tenantChanged = true;
        return result;
      }
      // The same for a reset: saving would undo it.
      if (this.resets !== resetsBefore) {
        console.log('[Cortex] checkpoints reset during the sync: nothing saved, re-syncing');
        this.run.lastAttemptAt = null;
        result.checkpointsReset = true;
        return result;
      }

      if (learned) this.saveState(creds.api_url, learned);
      this.run.lastError = alerts.errors.length > 0
        ? { stage: 'alerts', message: alerts.errors[0], at: new Date().toISOString() }
        : null;

      // Until every alert was read by this version, no result is judged. The
      // two reconciliations are skipped with it (the SentinelOne sync skips them
      // only on a scope change or a failed sync). That costs nothing: they serve
      // the other EDRs, whose own syncs run them too, and neither reads Cortex
      // alerts while its evidence flags are off (edr/vendor-settings.ts).
      if (this.alertsAreCurrent()) {
        result.enrichment = await this.runEnrichmentPass(es);
        // Asked again: a reset, another tenant or another key may have come since.
        if (this.alertsAreCurrent() && this.credentialsAre(creds)) {
          result.autoResolve = await this.runAutoResolvePass(client, es, creds);
        }
        result.agentKill = await runAgentKillReconciliation().catch(failedAgentKillPass);
        result.launchBlock = await runLaunchBlockReconciliation().catch(failedLaunchBlockPass);
      } else {
        console.log('[Cortex] results are not judged until all alerts were read');
      }

      // Posture needs no alerts, so it does not wait for a clean read of them.
      // The passes above take time: the tenant may have changed, or a reset come, since.
      const sameTenant = () => svc.getCortexCredentials()?.api_url === creds.api_url && this.resets === resetsBefore;
      if (this.failedPosture?.apiUrl !== creds.api_url) this.failedPosture = null;
      if (
        sameTenant()
        && due(this.tenantState().last_posture_sync, CORTEX_POSTURE_INTERVAL_MS, Date.now())
        && due(this.failedPosture?.at, POSTURE_RETRY_MS, Date.now())
      ) {
        result.posture = await this.runPosturePass(client, es, creds.api_url, sameTenant);
        const worked = Object.values(result.posture.parts ?? {}).some((p) => p.state === 'ok' || p.state === 'not_available');
        const at = new Date().toISOString();
        if (sameTenant()) {
          this.failedPosture = result.posture.parts && !worked ? { apiUrl: creds.api_url, at } : null;
          // Tried again by the next run: a pass that could not start, and one that read something
          // but could not store its status. One in which every part failed waits the hour, stored or not.
          if (worked && !result.posture.error) this.saveState(creds.api_url, { last_posture_sync: at });
        }
      }
      return result;
    } catch (err) {
      const message = describeError(err);
      this.run.lastError = { stage: 'setup', message, at: new Date().toISOString() };
      console.error(`[Cortex] sync failed: ${message}`);
      const result: CortexSyncResult = { timestamp, alerts: { fetched: 0, synced: 0, filtered: 0, duplicates: 0, errors: [message] } };
      this.run.lastSyncResult = result;
      return result;
    } finally {
      this.run.inProgress = false;
    }
  }

  /**
   * Where a read starts. `backfill` is the start of a first run; `longReread`
   * asks for the 14-day range of a tenant read by `creation_time`.
   */
  private async readFrom(es: Client, state: CortexSyncState, now: number, backfill: number, longReread: boolean): Promise<number> {
    const checkpoint = Date.parse(state.last_alert_sync ?? '');
    const firstRun = Number.isNaN(checkpoint);
    let from = firstRun ? backfill : checkpoint - OVERLAP_MS;
    // The version is current after this read, so it must reach every stored alert.
    if (firstRun || state.sync_version !== CORTEX_SYNC_VERSION) {
      const res = await es.search({ index: CORTEX_INDEX, size: 0, aggs: { oldest: { min: { field: 'created_at' } } } });
      const oldest = (res.aggregations?.oldest as { value?: number | null } | undefined)?.value;
      from = Math.max(Math.min(from, oldest ? oldest - OVERLAP_MS : backfill), earliest(now));
    }
    if (firstRun) return from;
    if (due(state.last_reread, REREAD_EVERY_MS, now)) {
      from = Math.min(from, rereadFrom(state.last_reread ?? state.last_alert_sync, REREAD_RANGE_MS, now));
    }
    if (longReread) {
      from = Math.min(from, rereadFrom(state.last_long_reread ?? state.last_alert_sync, LONG_REREAD_RANGE_MS, now));
    }
    return from;
  }

  /** `learned` is the state to store: present only when the read was clean. */
  private async syncAlerts(
    client: CortexClient,
    es: Client,
    apiUrl: string,
    backfillDays: number | undefined,
    state: CortexSyncState,
  ): Promise<{ result: CortexAlertSyncResult; learned?: CortexSyncState }> {
    const now = Date.now();
    const out: CortexAlertSyncResult = { fetched: 0, synced: 0, filtered: 0, duplicates: 0, errors: [] };
    let learned: CortexSyncState | undefined;

    try {
      const days = Math.min(Math.max(backfillDays ?? CORTEX_DEFAULT_BACKFILL_DAYS, 1), CORTEX_MAX_BACKFILL_DAYS);
      const backfill = now - days * DAY_MS;
      const byCreation = state.time_field === 'creation_time';
      const longReread = byCreation && due(state.last_long_reread, LONG_REREAD_EVERY_MS, now);
      const from = await this.readFrom(es, state, now, backfill, longReread);

      const { window } = await acceptedWindow(client, {
        from,
        to: now,
        // The daily re-read is also when the better time field gets another try.
        field: byCreation && !longReread ? 'creation_time' : 'server_creation_time',
        api: state.alerts_api ?? 'v2',
      });
      // Just switched: an alert that arrived since the checkpoint may have been
      // created long before it, and only the long range finds it now.
      if (window.field === 'creation_time' && !byCreation && state.last_alert_sync) {
        window.from = Math.min(window.from, rereadFrom(state.last_alert_sync, LONG_REREAD_RANGE_MS, now));
      }

      let retryNeeded = false;
      let anyId = false;
      const read = await fetchWindow(client, window, async (page) => {
        out.fetched += page.length;
        const docs = page.map(transformCortexAlert).filter((d): d is CortexAlertDoc => d !== null);
        out.filtered += page.length - docs.length;
        anyId ||= docs.length > 0 || page.some((alert) => cortexAlertId(alert) !== undefined);
        if (docs.length > 0 && await this.storeAlerts(es, apiUrl, docs, out)) retryNeeded = true;
      });

      if (out.fetched > 0 && !anyId) {
        throw new Error(`None of the ${out.fetched} alerts read from Cortex XDR has an alert id: the reply has a shape this version does not know`);
      }
      // Normal for firewall and identity alerts, but a renamed host field would look the same.
      if (out.fetched > 0 && out.filtered === out.fetched) {
        console.warn(`[Cortex] ${out.fetched} alert(s) read and all skipped: none names a host or an endpoint`);
      }
      out.duplicates = read.duplicates;
      if (read.duplicates > 0) {
        console.warn(`[Cortex] ${read.duplicates} of ${read.fetched} alerts were sent more than once: the list may have shifted while it was read`);
      }
      // One refused document is that document's problem; all of them is the index's.
      const usable = out.fetched - out.filtered;
      if (usable > 0 && out.synced === 0) {
        throw new Error(`Elasticsearch refused all ${usable} alerts: ${out.errors[0]}`);
      }
      if (!retryNeeded) {
        const at = new Date(now).toISOString();
        learned = {
          last_alert_sync: at,
          sync_version: CORTEX_SYNC_VERSION,
          time_field: window.field,
          alerts_api: window.api,
          ...(window.from <= now - REREAD_RANGE_MS ? { last_reread: at } : {}),
          ...(window.from <= now - LONG_REREAD_RANGE_MS ? { last_long_reread: at } : {}),
          // Only when there were some: saving merges, so the last ones seen stay.
          ...(read.duplicates > 0 ? { duplicate_alerts: read.duplicates, duplicate_alerts_at: at } : {}),
        };
      }
    } catch (err) {
      out.errors.unshift(describeError(err));
    }

    if (out.errors.length > 0) console.error(`[Cortex] alert sync: ${out.errors.length} error(s): ${out.errors[0]}`);
    console.log(`[Cortex] alert sync: fetched=${out.fetched} synced=${out.synced} filtered=${out.filtered} errors=${out.errors.length}`);
    return { result: out, learned };
  }

  /** Store one page. True when a document failed in a way worth reading it again. */
  private async storeAlerts(es: Client, apiUrl: string, docs: CortexAlertDoc[], out: CortexAlertSyncResult): Promise<boolean> {
    for (const doc of docs) warnUnknownAction(doc.action_raw);
    // update + doc_as_upsert keeps the f0rtika.* fields other passes wrote.
    const tenant = cortexTenantKey(apiUrl);
    const operations = docs.flatMap((alert) => {
      const doc: StoredCortexAlertDoc = { ...alert, tenant };
      return [
        { update: { _index: CORTEX_INDEX, _id: cortexDocId(apiUrl, alert.alert_id), retry_on_conflict: 3 } },
        { doc, doc_as_upsert: true },
      ];
    });
    const res = await es.bulk({ operations, refresh: 'wait_for' });
    const failed = res.errors ? res.items.map((item) => item.update).filter((op) => op?.error) : [];
    out.synced += docs.length - failed.length;
    let retry = false;
    for (const op of failed) {
      // Only a 400 (mapping, parsing) is about the document and fails the same
      // way every time: it is reported, but does not hold the checkpoint back.
      // Anything else (no permission, no index, throttling) can be put right.
      if (op?.status !== 400) retry = true;
      if (out.errors.length < MAX_LISTED_ERRORS) out.errors.push(`${op?._id}: ${op?.error?.reason}`);
    }
    return retry;
  }

  /**
   * Correlate Cortex alerts with test results (the shared EDR pass, writing
   * f0rtika.cortex_*). Does nothing until every stored alert was read by this
   * version. Never throws: failures are returned, and the next poll tries again.
   */
  async runEnrichmentPass(es?: Client): Promise<EnrichmentPassResult> {
    const empty = (errors: string[] = []): EnrichmentPassResult => ({
      scanned: 0, detected: 0, stageDetected: 0, skipped: 0, batches: 0, alertsMarkedCorrelated: 0, stageDetectionsRemoved: 0, detectionsRemoved: 0, preventionsRemoved: 0, removedFlagDocs: [], noRunEvidenceDocs: [], errors, durationMs: 0,
    });
    try {
      if (!this.alertsAreCurrent()) return empty();
      const client = es ?? this.getEsClient();
      const indexPattern = new SettingsService().getSettings().indexPattern;
      const result = await new CortexEnrichmentService(client, indexPattern).runEnrichmentPass({ lookbackDays: 90 });
      console.log(
        `[Cortex-Enrichment] scanned=${result.scanned} detected=${result.detected} ` +
        `stageDetected=${result.stageDetected} alertsCorrelated=${result.alertsMarkedCorrelated} ` +
        `durationMs=${result.durationMs} errors=${result.errors.length}`,
      );
      for (const e of result.errors.slice(0, 5)) console.warn(`[Cortex-Enrichment-ERROR] ${e}`);
      return result;
    } catch (err) {
      const message = describeError(err);
      console.error(`[Cortex-Enrichment] pass threw: ${message}`);
      return empty([message]);
    }
  }

  /** Resolve the alerts of tests in Cortex (off by default). Never throws. */
  private async runAutoResolvePass(client: CortexClient, es: Client, creds: CortexCredentials): Promise<AutoResolvePassResult> {
    let mode: AutoResolveMode = 'disabled';
    try {
      mode = this.settingsService().getCortexAutoResolveMode();
      const resets = this.resets;
      // Asked before each write: the opt-in must still stand, for this tenant and these credentials.
      const mayWrite = (): boolean => this.resets === resets
        && this.credentialsAre(creds)
        && this.settingsService().getCortexAutoResolveMode() === mode;
      const alertsApi = this.tenantState().alerts_api ?? 'v2';
      const result = await new CortexAutoResolveService(es, client, mode, creds.api_url, alertsApi, mayWrite).runAutoResolvePass();
      if (mode !== 'disabled') {
        console.log(
          `[Cortex-AutoResolve] mode=${mode} candidates=${result.candidates} resolved=${result.patched} ` +
          `wouldResolve=${result.wouldPatch} skipped=${result.skipped} left=${result.leftForNextPass ?? 0} errors=${result.errors.length}`,
        );
        for (const e of result.errors.slice(0, 5)) console.warn(`[Cortex-AutoResolve-ERROR] ${e}`);
      }
      return result;
    } catch (err) {
      const message = describeError(err);
      console.error(`[Cortex-AutoResolve] pass threw: ${message}`);
      return { mode, candidates: 0, patched: 0, wouldPatch: 0, skipped: 0, errors: [message], durationMs: 0 };
    }
  }

  private async runPosturePass(client: CortexClient, es: Client, apiUrl: string, stillWanted: () => boolean): Promise<CortexPosturePassResult> {
    const result = await new CortexPostureService(es, client, apiUrl).runPosturePass(stillWanted);
    const parts = Object.entries(result.parts ?? {});
    console.log(`[Cortex-Posture] ${parts.map(([name, p]) => `${name}=${p.count ?? p.state}`).join(' ')} score=${result.protectionScore} durationMs=${result.durationMs}`);
    if (result.error) console.warn(`[Cortex-Posture-ERROR] ${result.error}`);
    return result;
  }

  /** Make the next run a backfill. A run in progress saves nothing. */
  resetCheckpoints(): void {
    this.resets++;
    this.failedPosture = null;
    this.settingsService().resetCortexSyncState();
  }

  /** Result and error of a run for another tenant than the configured one are left out. */
  getSyncStatus(): CortexSyncStatus {
    const state = this.tenantState();
    const ofTenant = this.runApiUrl === (this.settingsService().getCortexCredentials()?.api_url ?? null);
    const run = ofTenant ? this.run : { ...this.run, lastSyncResult: null, lastError: null };
    return {
      lastAlertSync: state.last_alert_sync ?? null,
      late_alerts_limited: state.time_field === 'creation_time',
      skippedAlerts: run.lastSyncResult?.alerts?.filtered ?? 0,
      duplicateAlerts: state.duplicate_alerts ?? 0,
      duplicateAlertsAt: state.duplicate_alerts_at ?? null,
      ...run,
    };
  }
}
