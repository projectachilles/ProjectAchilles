// Auto-resolve for the Cortex XDR integration (the Sophos pattern): closes
// alerts the enrichment pass matched to an Achilles test, so that continuous
// validation doesn't fill the analysts' queue. The only code that changes
// anything in the organization's Cortex XDR.
//
// Fail closed: only alerts of this tenant, only those whose own files name their
// test (`namesTest`), only those Cortex itself still reports as new, and only while the opt-in stands (`mayWrite`, asked directly
// before each send). One write per alert, with a comment that names its test.
// Receipts go on the alert document, never on a test result.
//
// An alert is never sent twice. A mark (f0rtika.auto_resolve_attempted_at) is
// stored before the write and goes with the receipt. When the outcome is not
// known, or the receipt could not be stored, the mark stays: such an alert is
// never written to again, and the next enabled pass settles it from the status
// Cortex has then. An analyst may have reopened it meanwhile.
//
// Dry run writes f0rtika.auto_resolve_dry_run_at (never auto_resolved), and an
// enabled pass ignores dry-run receipts, so switching modes works.

import type { Client } from '@elastic/elasticsearch';
import type { QueryDslQueryContainer } from '@elastic/elasticsearch/lib/api/types.js';
import {
  CORTEX_ALERT_ID_RE, CortexApiError, CortexPermissionError, CortexWriteStoppedError, type CortexClient,
} from './cortex-client.js';
import { CORTEX_INDEX } from './index-management.js';
import { cortexAlertId, cortexDocId, cortexResolution, cortexTenantKey, transformCortexAlert } from './normalize.js';
import type { CortexAlertDoc } from './normalize.js';
import { describeError } from '../shared/networkError.js';
import type { AutoResolveMode, AutoResolvePassOptions, AutoResolvePassResult } from '../../types/edr.js';
import type { CortexAlertsApi } from '../../types/cortex.js';

const DEFAULT_MAX_PER_PASS = 30;
const DEFAULT_MAX_DURATION_MS = 30_000;
/** Marked alerts settled per pass; with the candidates they must fit into one read of 100 ids. */
const MAX_SETTLED_PER_PASS = 30;
/**
 * By the alert's own time. Old alerts that Cortex no longer holds would
 * otherwise take every place of the oldest-first queue and block it for good.
 */
const MAX_AGE_DAYS = 30;

/** The only status (as normalize.ts stores it) auto-resolve acts on. */
const OPEN_STATUS = 'new';
/** What our own write leaves in Cortex (cortexResolution()). */
const OUR_RESOLUTION = 'resolved_security_testing';
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Any UUID in a stored file name or path, which are lower case. */
const HOLDS_UUID = '.*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}.*';
const EVIDENCE_FIELDS = ['evidence_filenames', 'evidence_filepaths'] as const;
/**
 * The search finds any UUID, also one of an installer; which one it is, is
 * checked here. So more is read than a pass takes, or those would fill it.
 */
const CANDIDATES_READ = 500;
/** Refused by Cortex before anything was applied: a bad request, the key or its role, no such API, too many requests. */
const NOT_APPLIED_STATUSES = [400, 401, 403, 404, 429];

type ActiveMode = 'enabled' | 'dry_run';

interface AlertRef {
  docId: string;
  alertId: string;
  testUuid: string;
  source: AlertSource;
}

interface AlertSource {
  evidence_filenames?: unknown;
  evidence_filepaths?: unknown;
  alert_id?: unknown;
  status?: unknown;
  f0rtika?: { achilles_test_uuid?: unknown; auto_resolved?: unknown; auto_resolve_attempted_at?: unknown };
}

/** What Cortex has now; `doc` is null when the alert could not be read. */
interface LiveAlert {
  resolution: string;
  doc: Pick<CortexAlertDoc, 'status' | 'resolved_at'> | null;
}

export type CortexResolveClient = Pick<CortexClient, 'permissionMode' | 'getAlertsByIds' | 'resolveAlertsAsSecurityTesting'>;

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * Whether a file name or path of the alert holds the test's UUID, as those of
 * its binaries do. Enrichment also matches by a word of the bundle's name, which
 * can be that of a real product: such an alert may be a real one.
 */
const namesTest = (source: AlertSource | undefined, testUuid: string): boolean =>
  testUuid !== '' && EVIDENCE_FIELDS.flatMap((f) => source?.[f]).some((v) => text(v).toLowerCase().includes(testUuid.toLowerCase()));

/** Whether an error from the write means that the alert was surely not changed. */
const notApplied = (err: unknown): boolean =>
  err instanceof CortexWriteStoppedError
  || err instanceof CortexPermissionError
  || (err instanceof CortexApiError && NOT_APPLIED_STATUSES.includes(err.statusCode));

export class CortexAutoResolveService {
  constructor(
    private readonly es: Client,
    private readonly client: CortexResolveClient,
    private readonly mode: AutoResolveMode,
    private readonly apiUrl: string,
    private readonly alertsApi: CortexAlertsApi,
    /** Whether the mode of this pass still stands, for the tenant and credentials it runs with. */
    private readonly mayWrite: () => boolean,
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

  private async run(mode: ActiveMode, opts: AutoResolvePassOptions, startedAt: number, result: AutoResolvePassResult): Promise<void> {
    // Only an enabled pass settles them: a dry run says nothing about real writes.
    const marked = mode === 'enabled' ? await this.findMarked() : [];
    const found = await this.findCandidates(opts.maxPerPass ?? DEFAULT_MAX_PER_PASS, mode);
    result.candidates = found.length;
    const candidates = await this.usable(found, mode, result);
    const asked = [...marked, ...candidates];
    if (asked.length === 0) return;

    let live: Map<string, LiveAlert>;
    try {
      live = await this.readLive(asked.map((c) => c.alertId));
      // Every alert gone at once is more likely an answer to another question.
      if (!asked.some((c) => live.has(c.alertId))) {
        throw new Error(`Cortex XDR returned none of the ${asked.length} alert(s) asked for`);
      }
    } catch (err) {
      result.skipped += candidates.length;
      result.errors.push(`live status: ${describeError(err)}`);
      return;
    }

    for (const c of marked) await this.settle(c, live.get(c.alertId), result);

    const deadline = startedAt + (opts.maxDurationMs ?? DEFAULT_MAX_DURATION_MS);
    for (const [i, c] of candidates.entries()) {
      const left = candidates.length - i;
      if (Date.now() > deadline || !this.allowed()) {
        result.leftForNextPass = left;
        return;
      }
      const current = live.get(c.alertId);
      if (current?.doc?.status !== OPEN_STATUS) {
        result.skipped++;
        if (current === undefined) await this.writeReceipt(c, mode, result, 'not_found');
        else if (current.doc) await this.updateAlert(c, { ...current.doc }, result);
      } else if (mode === 'dry_run') {
        console.log(`[Cortex-AutoResolve-DryRun] would_resolve id=${c.alertId} test_uuid=${c.testUuid}`);
        result.wouldPatch++;
        await this.writeReceipt(c, mode, result);
      } else {
        const outcome = await this.resolve(c, deadline, result);
        if (outcome === 'done') continue;
        // An alert that was surely not changed is tried again; one that may have been is not.
        const next = outcome === 'not_applied' ? left : left - 1;
        if (next > 0) result.leftForNextPass = next;
        return;
      }
    }
  }

  /** Mark, write, receipt. Anything but `done` ends the pass. */
  private async resolve(c: AlertRef, deadline: number, result: AutoResolvePassResult): Promise<'done' | 'not_applied' | 'unclear'> {
    if (!await this.mark(c, result)) {
      result.skipped++;
      return 'done';
    }
    let updated: string[];
    try {
      updated = await this.client.resolveAlertsAsSecurityTesting(
        [c.alertId], CortexAutoResolveService.commentFor(c.testUuid),
        // The time again too: storing the mark can take minutes, and the live status ages meanwhile.
        () => Date.now() <= deadline && this.allowed(),
      );
    } catch (err) {
      // Withdrawn by us (time, or the opt-in ended): no error.
      if (!(err instanceof CortexWriteStoppedError)) result.errors.push(`${c.alertId}: ${describeError(err)}`);
      if (!notApplied(err)) return 'unclear';
      // If this fails the mark stays, and the alert is not sent again.
      await this.updateAlert(c, { f0rtika: { auto_resolve_attempted_at: null } }, result);
      return 'not_applied';
    }
    if (updated.includes(c.alertId)) {
      console.log(`[Cortex-AutoResolve] resolved id=${c.alertId} test_uuid=${c.testUuid}`);
      result.patched++;
      await this.writeReceipt(c, 'enabled', result);
    } else {
      result.errors.push(`${c.alertId}: not_applied`);
      await this.writeReceipt(c, 'enabled', result, 'not_applied');
    }
    return 'done';
  }

  /** Give an alert whose write had no known outcome its receipt. It is never written to again. */
  private async settle(c: AlertRef, live: LiveAlert | undefined, result: AutoResolvePassResult): Promise<void> {
    if (live === undefined) {
      await this.writeReceipt(c, 'enabled', result, 'not_found');
    } else if (live.doc && live.resolution === OUR_RESOLUTION) {
      console.log(`[Cortex-AutoResolve] resolved id=${c.alertId} test_uuid=${c.testUuid} (confirmed by a later read)`);
      await this.writeReceipt(c, 'enabled', result, undefined, live.doc);
    } else if (live.doc) {
      result.errors.push(`${c.alertId}: unconfirmed`);
      await this.writeReceipt(c, 'enabled', result, 'unconfirmed', live.doc);
    }
  }

  private allowed(): boolean {
    try {
      return this.mayWrite();
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------

  /** The candidates that can be sent. The others are skipped here. */
  private async usable(found: AlertRef[], mode: ActiveMode, result: AutoResolvePassResult): Promise<AlertRef[]> {
    const usable: AlertRef[] = [];
    let noTest = 0;
    for (const c of found) {
      if (c.docId === cortexDocId(this.apiUrl, c.alertId) && UUID_RE.test(c.testUuid) && CORTEX_ALERT_ID_RE.test(c.alertId)) {
        usable.push(c);
        continue;
      }
      result.skipped++;
      if (c.docId !== cortexDocId(this.apiUrl, c.alertId)) continue;
      if (!UUID_RE.test(c.testUuid)) noTest++;
      // Refused by the client on every pass, and the common read would fail for all.
      else await this.writeReceipt(c, mode, result, 'invalid_id');
    }
    if (noTest > 0) result.errors.push(`${noTest} alert(s) skipped: the test id is not a UUID`);
    return usable;
  }

  /** New alerts of this tenant that name the test they are matched to, without a mark or a receipt for this mode, oldest match first. */
  private async findCandidates(size: number, mode: ActiveMode): Promise<AlertRef[]> {
    const found = await this.findAlerts(Math.max(size, CANDIDATES_READ), 'f0rtika.achilles_matched_at', [
      { term: { 'f0rtika.achilles_correlated': true } },
      { exists: { field: 'f0rtika.achilles_test_uuid' } },
      { term: { status: OPEN_STATUS } },
      { range: { created_at: { gte: `now-${MAX_AGE_DAYS}d` } } },
      // `.keyword`: the text field itself holds only the parts between the hyphens.
      { bool: { should: EVIDENCE_FIELDS.map((f) => ({ regexp: { [`${f}.keyword`]: { value: HOLDS_UUID } } })), minimum_should_match: 1 } },
    ], [
      { exists: { field: 'f0rtika.auto_resolve_attempted_at' } },
      // A real receipt also satisfies a dry run; a dry-run receipt only dry runs.
      ...(mode === 'dry_run' ? [{ exists: { field: 'f0rtika.auto_resolve_dry_run_at' } }] : []),
    ]);
    // A test id that is no UUID goes on, to be reported by usable(), which skips it.
    return found.filter((c) => !UUID_RE.test(c.testUuid) || namesTest(c.source, c.testUuid)).slice(0, size);
  }

  /** Alerts of this tenant with a mark and no receipt, whatever their status, oldest mark first. */
  private async findMarked(): Promise<AlertRef[]> {
    const marked = await this.findAlerts(MAX_SETTLED_PER_PASS, 'f0rtika.auto_resolve_attempted_at', [
      { exists: { field: 'f0rtika.auto_resolve_attempted_at' } },
    ]);
    return marked.filter((c) => c.docId === cortexDocId(this.apiUrl, c.alertId) && CORTEX_ALERT_ID_RE.test(c.alertId));
  }

  /** Alert documents of this tenant without a real receipt. */
  private async findAlerts(
    size: number, oldestBy: string, filter: QueryDslQueryContainer[], mustNot: QueryDslQueryContainer[] = [],
  ): Promise<AlertRef[]> {
    const res = await this.es.search<AlertSource>({
      index: CORTEX_INDEX,
      size,
      query: {
        bool: {
          filter: [{ term: { doc_type: 'alert' } }, { term: { tenant: cortexTenantKey(this.apiUrl) } }, ...filter],
          must_not: [{ term: { 'f0rtika.auto_resolved': true } }, ...mustNot],
        },
      },
      sort: [{ [oldestBy]: { order: 'asc', unmapped_type: 'date' } }],
      _source: ['alert_id', 'f0rtika.achilles_test_uuid', ...EVIDENCE_FIELDS],
    });
    return res.hits.hits.map((h) => ({
      docId: text(h._id),
      alertId: text(h._source?.alert_id),
      testUuid: text(h._source?.f0rtika?.achilles_test_uuid),
      source: h._source ?? {},
    }));
  }

  /** What Cortex has now, per alert it returned. */
  private async readLive(ids: string[]): Promise<Map<string, LiveAlert>> {
    const live = new Map<string, LiveAlert>();
    for (const raw of await this.client.getAlertsByIds(ids, this.alertsApi)) {
      const id = cortexAlertId(raw);
      // Sent twice: a status that forbids the write wins.
      if (id === undefined || (live.has(id) && live.get(id)?.doc?.status !== OPEN_STATUS)) continue;
      const doc = transformCortexAlert(raw);
      live.set(id, { resolution: cortexResolution(raw), doc: doc && { status: doc.status, resolved_at: doc.resolved_at } });
    }
    return live;
  }

  // ---------------------------------------------------------------------------
  // The alert document
  // ---------------------------------------------------------------------------

  /**
   * Store the mark; only then may the alert be sent. A search can lag behind the
   * last update, so the document itself is read, and the mark is stored only
   * when nothing changed it since.
   */
  private async mark(c: AlertRef, result: AutoResolvePassResult): Promise<boolean> {
    try {
      const now = await this.es.get<AlertSource>({ index: CORTEX_INDEX, id: c.docId });
      const f0rtika = now._source?.f0rtika;
      if (now._source?.status !== OPEN_STATUS || !namesTest(now._source, c.testUuid)) return false;
      if (f0rtika?.auto_resolved === true || f0rtika?.auto_resolve_attempted_at != null) return false;
      await this.es.update({
        index: CORTEX_INDEX,
        id: c.docId,
        doc: { f0rtika: { auto_resolve_attempted_at: new Date().toISOString() } },
        if_seq_no: now._seq_no,
        if_primary_term: now._primary_term,
      });
      return true;
    } catch (err) {
      result.errors.push(`${c.alertId}: not sent, the attempt could not be recorded: ${describeError(err)}`);
      return false;
    }
  }

  /** `live` is the status to store with it; without one, a receipt without an error stores `resolved`. */
  private async writeReceipt(
    c: AlertRef, mode: ActiveMode, result: AutoResolvePassResult, error?: string, live?: LiveAlert['doc'],
  ): Promise<void> {
    const now = new Date().toISOString();
    if (mode === 'dry_run') {
      await this.updateAlert(c, {
        f0rtika: { auto_resolve_dry_run_at: now, auto_resolve_mode: mode, ...(error ? { auto_resolve_error: error } : {}) },
      }, result);
      return;
    }
    await this.updateAlert(c, {
      f0rtika: {
        auto_resolved: true,
        auto_resolved_at: now,
        auto_resolve_mode: mode,
        // Always written: an error of an earlier dry run must not stay on a resolved alert.
        auto_resolve_error: error ?? null,
        auto_resolve_attempted_at: null,
      },
      ...(live ?? (error ? {} : { status: 'resolved', resolved_at: now })),
    }, result);
  }

  /** A failure is only reported: what is stored then never allows a second write. */
  private async updateAlert(c: AlertRef, doc: Record<string, unknown>, result: AutoResolvePassResult): Promise<void> {
    try {
      await this.es.update({ index: CORTEX_INDEX, id: c.docId, doc, retry_on_conflict: 3 });
    } catch (err) {
      result.errors.push(`${c.alertId}: the alert document could not be updated: ${describeError(err)}`);
    }
  }
}
