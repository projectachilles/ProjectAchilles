// The test versions of every library repository behind one service: one
// TestVersionsService per Git repository (the main library and, when one is
// configured, the organization's own), each with its own published state.
// Without an own repository every method is the main service's own.

import type { TestVersionIdentity } from '../../types/testVersion.js';
import type { TestSourceProvenance } from '../../types/test.js';
import type { BuildVersionSource } from '../tests/buildService.js';
import { CheckBusyError } from './testVersions.service.js';
import type { PublishedState } from './testVersions.service.js';

export type RepositoryKind = 'main' | 'own';

/** What the routes, the build service and the result version states read. */
export interface VersionsService extends BuildVersionSource {
  readonly gitEnabled: boolean;
  synced(): Promise<Map<string, TestVersionIdentity>>;
  /** The main repository's working copy commit. */
  syncedCommit(): Promise<{ hash: string; date: string } | null>;
  syncedError(): string | null;
  published(): PublishedState;
  publishedBySource(): Array<{ kind: 'main' | 'own'; state: PublishedState }>;
  /** The repository whose published state a test is judged by: the one the console lists it from (custom: main). */
  publishedSourceOf(uuid: string): 'main' | 'own';
  check(): Promise<PublishedState>;
  /**
   * Record each repository's local published ref as its published version.
   * `succeeded` names the repositories whose pull just succeeded (undefined:
   * all): one whose pull failed keeps its state, never reads as checked now.
   */
  recordPublishedFromLocal(succeeded?: ReadonlySet<RepositoryKind>): Promise<void>;
  afterSync(): void;
  start(): void;
  stop(): void;
}

export interface LibraryVersionsOptions {
  main: VersionsService;
  own?: VersionsService;
  /** Which source the console lists a test from (custom, own, upstream); undefined when it lists it from none. */
  winner: (uuid: string) => TestSourceProvenance | undefined;
}

/**
 * `winner` from a listing of the tests, read at most once per `ttlMs`
 * (published() asks once per published test, on every request).
 */
export function winnerOf(
  list: () => Array<{ uuid: string; provenance: TestSourceProvenance }>,
  ttlMs = 2_000,
  now: () => number = Date.now,
): (uuid: string) => TestSourceProvenance | undefined {
  let cache: { at: number; map: Map<string, TestSourceProvenance> } | null = null;
  return (uuid) => {
    const t = now();
    if (!cache || t - cache.at >= ttlMs) {
      cache = { at: t, map: new Map(list().map(l => [l.uuid, l.provenance])) };
    }
    return cache.map.get(uuid);
  };
}

function firstRejection(results: PromiseSettledResult<unknown>[]): unknown {
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  return failed ? failed.reason : undefined;
}

export class LibraryVersions implements VersionsService {
  readonly gitEnabled: boolean;
  private readonly main: VersionsService;
  private readonly own?: VersionsService;
  private readonly winner: LibraryVersionsOptions['winner'];

  constructor(opts: LibraryVersionsOptions) {
    this.main = opts.main;
    this.own = opts.own;
    this.winner = opts.winner;
    this.gitEnabled = opts.main.gitEnabled || (opts.own?.gitEnabled ?? false);
  }

  private children(): VersionsService[] {
    return this.own ? [this.main, this.own] : [this.main];
  }

  async synced(): Promise<Map<string, TestVersionIdentity>> {
    if (!this.own) return this.main.synced();
    const [main, own] = await Promise.all([this.main.synced(), this.own.synced()]);
    // The two list disjoint tests; on a race with a sync the listing decides.
    const out = new Map(main);
    for (const [uuid, id] of own) {
      if (!out.has(uuid) || this.winner(uuid) === 'own') out.set(uuid, id);
    }
    return out;
  }

  syncedCommit(): Promise<{ hash: string; date: string } | null> {
    return this.main.syncedCommit();
  }

  syncedError(): string | null {
    for (const c of this.children()) {
      const error = c.syncedError();
      if (error !== null) return error;
    }
    return null;
  }

  /**
   * One published state for the page. A test's published identity comes from
   * the repository the console lists it from (a custom test from the main
   * one), and from no other: an own test its repository has not published yet
   * is never compared with the f0_library version it overrides. A test the
   * console does not list comes from any repository that publishes it.
   */
  published(): PublishedState {
    if (!this.own) return this.main.published();
    const main = this.main.published();
    const own = this.own.published();
    const byTest = new Map<string, TestVersionIdentity>();
    for (const uuid of new Set([...main.byTest.keys(), ...own.byTest.keys()])) {
      const w = this.winner(uuid);
      const id = w === undefined
        ? main.byTest.get(uuid) ?? own.byTest.get(uuid)
        : (w === 'own' ? own : main).byTest.get(uuid);
      if (id) byTest.set(uuid, id);
    }
    const checked = [main.checkedAt, own.checkedAt].filter((c): c is string => c !== null);
    const failed = [main, own].find(s => s.error !== null);
    return {
      checkedAt: checked.length ? checked.reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a)) : null,
      commit: main.commit,
      commitDate: main.commitDate,
      error: failed?.error ?? null,
      errorAt: failed?.errorAt ?? null,
      byTest,
      newTests: main.newTests + own.newTests,
    };
  }

  publishedBySource(): Array<{ kind: 'main' | 'own'; state: PublishedState }> {
    const out: Array<{ kind: 'main' | 'own'; state: PublishedState }> = [{ kind: 'main', state: this.main.published() }];
    if (this.own) out.push({ kind: 'own', state: this.own.published() });
    return out;
  }

  publishedSourceOf(uuid: string): 'main' | 'own' {
    return this.own && this.winner(uuid) === 'own' ? 'own' : 'main';
  }

  /** The child that lists the test answers (they list disjoint tests): the own one, else the main one. */
  async current(uuid: string): Promise<{ identity: TestVersionIdentity; modified: boolean } | null> {
    if (this.own) {
      const fromOwn = await this.own.current(uuid);
      if (fromOwn !== null) return fromOwn;
    }
    return this.main.current(uuid);
  }

  /** Checks every repository; busy only when every one is (a check or sync is running). */
  async check(): Promise<PublishedState> {
    if (!this.own) return this.main.check();
    const results = await Promise.allSettled(this.children().map(c => c.check()));
    const errors = results
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map(r => r.reason as unknown);
    const other = errors.find(e => !(e instanceof CheckBusyError));
    if (other !== undefined) throw other;
    if (errors.length === results.length) throw new CheckBusyError();
    return this.published();
  }

  /** Records the repositories in `succeeded` (all when undefined), then passes on the first failure. */
  async recordPublishedFromLocal(succeeded?: ReadonlySet<RepositoryKind>): Promise<void> {
    const wanted = (kind: RepositoryKind): boolean => !succeeded || succeeded.has(kind);
    if (!this.own) return wanted('main') ? this.main.recordPublishedFromLocal() : undefined;
    const children: VersionsService[] = [];
    if (wanted('main')) children.push(this.main);
    if (wanted('own')) children.push(this.own);
    const results = await Promise.allSettled(children.map(c => c.recordPublishedFromLocal()));
    const error = firstRejection(results);
    if (error !== undefined) throw error;
  }

  afterSync(): void {
    for (const c of this.children()) c.afterSync();
  }

  start(): void {
    for (const c of this.children()) c.start();
  }

  stop(): void {
    for (const c of this.children()) c.stop();
  }
}
