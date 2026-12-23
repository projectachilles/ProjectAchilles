// Auto-resolve for the Cortex XDR integration (the Sophos pattern): closes
// alerts the enrichment pass matched to an Achilles test, so that continuous
// validation doesn't fill the analysts' queue. The only code that changes
// anything in the organization's Cortex XDR.
//
// Fail closed: only alerts of this tenant, and only those Cortex itself still
// reports as new right before the write. One write per alert, with a comment
// that names its test. Receipts go on the alert document, never on a test result.
//
// An error from the write never means that nothing was changed, so it leaves no
// receipt: the next pass reads the live status again. The request and its reply
// follow the public documentation; not validated live.
//
// Dry run writes f0rtika.auto_resolve_dry_run_at (never auto_resolved), and an
// enabled pass ignores dry-run receipts, so switching modes works.

import type { Client } from '@elastic/elasticsearch';
import { CORTEX_ALERT_ID_RE, CortexApiError, CortexPermissionError, type CortexClient } from './cortex-client.js';
import { CORTEX_INDEX } from './index-management.js';
import { cortexAlertId, cortexDocId, cortexTenantKey, transformCortexAlert } from './normalize.js';
import type { CortexAlertDoc } from './normalize.js';
import { describeError } from '../shared/networkError.js';
import type { AutoResolveMode, AutoResolvePassOptions, AutoResolvePassResult } from '../../types/edr.js';
import type { CortexAlertsApi } from '../../types/cortex.js';

const DEFAULT_MAX_PER_PASS = 30;
const DEFAULT_MAX_DURATION_MS = 30_000;

/** The only status (as normalize.ts stores it) auto-resolve acts on. */
const OPEN_STATUS = 'new';
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

interface Candidate {
  docId: string;
  alertId: string;
  testUuid: string;
}

type LiveStatus = Pick<CortexAlertDoc, 'status' | 'resolved_at'>;

export type CortexResolveClient = Pick<CortexClient, 'permissionMode' | 'getAlertsByIds' | 'resolveAlertsAsSecurityTesting'>;

export class CortexAutoResolveService {
  constructor(
    private readonly es: Client,
    private readonly client: CortexResolveClient,
    private readonly mode: AutoResolveMode,
    private readonly apiUrl: string,
    private readonly alertsApi: CortexAlertsApi,
  ) {}

  static commentFor(testUuid: string): string {
    return `Achilles test ${testUuid}: authorized continuous validation. Resolved automatically by ProjectAchilles.`;
  }

  /** Never throws: failures are in the result's `errors`. */
  async runAutoResolvePass(opts: AutoResolvePassOptions = {}): Promise<AutoResolvePassResult> {
    const startedAt = Date.now();
    const mode = opts.modeOverride ?? this.mode;
    const result: AutoResolvePassResult = { mode, candidates: 0, patched: 0, wouldPatch: 0, skipped: 0, errors: [], durationMs: 0 };
    if (mode === 'enabled' && this.client.permissionMode !== 'response') {
      result.errors.push('auto-resolve is enabled but the integration is read-only: nothing was written (switch to Response mode or use dry_run)');
    } else if (mode === 'enabled' || mode === 'dry_run') {
      try {
        await this.run(mode, opts, startedAt, result);
      } catch (err) {
        result.errors.push(`pass: ${describeError(err)}`);
      }
    }
    result.durationMs = Date.now() - startedAt;
    return result;
  }

  private async run(mode: 'enabled' | 'dry_run', opts: AutoResolvePassOptions, startedAt: number, result: AutoResolvePassResult): Promise<void> {
    const found = await this.findCandidates(opts.maxPerPass ?? DEFAULT_MAX_PER_PASS, mode);
    result.candidates = found.length;

    const candidates: Candidate[] = [];
    for (const c of found) {
      if (c.docId !== cortexDocId(this.apiUrl, c.alertId) || !UUID_RE.test(c.testUuid)) {
        result.skipped++;
      } else if (!CORTEX_ALERT_ID_RE.test(c.alertId)) {
        // Refused by the client on every pass, and the read below would fail for all.
        result.skipped++;
        await this.writeReceipt(c, mode, result, 'invalid_id');
      } else {
        candidates.push(c);
      }
    }
    if (candidates.length === 0) return;

    let live: Map<string, LiveStatus | null>;
    try {
      live = await this.liveStatuses(candidates.map((c) => c.alertId));
    } catch (err) {
      result.skipped += candidates.length;
      result.errors.push(`live status: ${describeError(err)}`);
      return;
    }
    // Every candidate gone at once is more likely an answer to another question.
    if (!candidates.some((c) => live.has(c.alertId))) {
      result.skipped += candidates.length;
      result.errors.push(`live status: Cortex XDR returned none of the ${candidates.length} alert(s) asked for`);
      return;
    }

    const maxDurationMs = opts.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
    for (const c of candidates) {
      if (Date.now() - startedAt > maxDurationMs) return;
      const current = live.get(c.alertId);
      if (current?.status !== OPEN_STATUS) {
        result.skipped++;
        if (current) await this.updateAlert(c, { ...current }, result);
        else if (current === undefined) await this.writeReceipt(c, mode, result, 'not_found');
        continue;
      }
      if (mode === 'dry_run') {
        console.log(`[Cortex-AutoResolve-DryRun] would_resolve id=${c.alertId} test_uuid=${c.testUuid}`);
        result.wouldPatch++;
        await this.writeReceipt(c, mode, result);
        continue;
      }
      try {
        const updated = await this.client.resolveAlertsAsSecurityTesting([c.alertId], CortexAutoResolveService.commentFor(c.testUuid));
        if (updated.includes(c.alertId)) {
          result.patched++;
          await this.writeReceipt(c, mode, result);
        } else {
          result.errors.push(`${c.alertId}: not_applied`);
          await this.writeReceipt(c, mode, result, 'not_applied');
        }
      } catch (err) {
        result.errors.push(`${c.alertId}: ${describeError(err)}`);
        // The key or its role, or no such API: the same for every alert.
        if (err instanceof CortexPermissionError || (err instanceof CortexApiError && [401, 403, 404].includes(err.statusCode))) return;
      }
    }
  }

  /** New alerts of this tenant matched to a test and without a receipt for this mode, oldest match first. */
  private async findCandidates(size: number, mode: 'enabled' | 'dry_run'): Promise<Candidate[]> {
    const res = await this.es.search<{ alert_id?: unknown; f0rtika?: { achilles_test_uuid?: unknown } }>({
      index: CORTEX_INDEX,
      size,
      query: {
        bool: {
          filter: [
            { term: { doc_type: 'alert' } },
            { term: { tenant: cortexTenantKey(this.apiUrl) } },
            { term: { 'f0rtika.achilles_correlated': true } },
            { exists: { field: 'f0rtika.achilles_test_uuid' } },
            { term: { status: OPEN_STATUS } },
          ],
          must_not: [
            // A real receipt also satisfies a dry run; a dry-run receipt only dry runs.
            { term: { 'f0rtika.auto_resolved': true } },
            ...(mode === 'dry_run' ? [{ exists: { field: 'f0rtika.auto_resolve_dry_run_at' } }] : []),
          ],
        },
      },
      sort: [{ 'f0rtika.achilles_matched_at': { order: 'asc', unmapped_type: 'date' } }],
      _source: ['alert_id', 'f0rtika.achilles_test_uuid'],
    });
    const text = (v: unknown): string => (typeof v === 'string' ? v : '');
    return res.hits.hits.map((h) => ({
      docId: text(h._id),
      alertId: text(h._source?.alert_id),
      testUuid: text(h._source?.f0rtika?.achilles_test_uuid),
    }));
  }

  /** The status Cortex has now, per alert it returned; null when the alert could not be read. */
  private async liveStatuses(ids: string[]): Promise<Map<string, LiveStatus | null>> {
    const live = new Map<string, LiveStatus | null>();
    for (const raw of await this.client.getAlertsByIds(ids, this.alertsApi)) {
      const id = cortexAlertId(raw);
      // Sent twice: a status that forbids the write wins.
      if (id === undefined || (live.has(id) && live.get(id)?.status !== OPEN_STATUS)) continue;
      const doc = transformCortexAlert(raw);
      live.set(id, doc && { status: doc.status, resolved_at: doc.resolved_at });
    }
    return live;
  }

  private async writeReceipt(c: Candidate, mode: 'enabled' | 'dry_run', result: AutoResolvePassResult, error?: string): Promise<void> {
    const now = new Date().toISOString();
    if (mode === 'dry_run') {
      await this.updateAlert(c, {
        f0rtika: { auto_resolve_dry_run_at: now, auto_resolve_mode: mode, ...(error ? { auto_resolve_error: error } : {}) },
      }, result);
      return;
    }
    await this.updateAlert(c, {
      // The error is always written: one of an earlier dry run must not stay on a resolved alert.
      f0rtika: { auto_resolved: true, auto_resolved_at: now, auto_resolve_mode: mode, auto_resolve_error: error ?? null },
      ...(error ? {} : { status: 'resolved', resolved_at: now }),
    }, result);
  }

  /** A failure is only reported: the next pass reads the live status again before it acts. */
  private async updateAlert(c: Candidate, doc: Record<string, unknown>, result: AutoResolvePassResult): Promise<void> {
    try {
      await this.es.update({ index: CORTEX_INDEX, id: c.docId, doc, retry_on_conflict: 3 });
    } catch (err) {
      result.errors.push(`${c.alertId}: the alert document could not be updated: ${describeError(err)}`);
    }
  }
}
