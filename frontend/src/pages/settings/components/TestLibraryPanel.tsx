import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Library } from 'lucide-react';
import { browserApi } from '@/services/api/browser';
import type { LibraryReport, MissingReport, LibrarySourceStatus } from '@/types/test';
import { IntegrationCard, type IntegrationStatus } from './IntegrationCard';
import { labelsByProvenance, repoName, sourceLabel } from '@/lib/librarySource';
import { timeAgo } from './timeAgo';
import { codeUrl, LAYOUT_CODE_TEXT, WARNING_CODE_TEXT } from './libraryCodes';

type Source = LibraryReport['sources'][number];

const STATUS_TEXT: Record<LibrarySourceStatus['status'], string> = {
  synced: 'Synced', syncing: 'Syncing', error: 'Error', never_synced: 'Never synced',
};

function CodeLink({ code }: { code: string }) {
  return (
    <a href={codeUrl(code)} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline font-mono text-xs">
      {code}
    </a>
  );
}

function syncedAgo(iso: string | null): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : timeAgo(t);
}

/**
 * The local folder source exists on every install (an empty folder is created
 * on first start), so it is listed only when it holds tests or has something
 * to say: an empty, clean folder is noise above the libraries that matter.
 */
function shownSource(s: Source): boolean {
  return s.kind !== 'folder' || s.testCount > 0 || s.layout.length > 0 || s.error !== null || s.status === 'error';
}

function SourceItem({ source, minKit }: { source: Source; minKit: number }) {
  const ago = syncedAgo(source.lastSyncTime);
  return (
    <li className="rounded-md border border-border p-3 space-y-1">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium">{sourceLabel(source)}</span>
        {source.kind === 'own' && repoName(source.url) && <span className="text-sm">{repoName(source.url)}</span>}
        {source.branch && <span className="text-xs text-muted-foreground">{source.branch}</span>}
        {source.commitHash && <span className="font-mono text-xs text-muted-foreground">{source.commitHash.slice(0, 7)}</span>}
        <span className="text-xs">{STATUS_TEXT[source.status]}</span>
        <span className="text-xs text-muted-foreground">{source.testCount} {source.testCount === 1 ? 'test' : 'tests'}</span>
        {ago && <span className="text-xs text-muted-foreground">synced {ago}</span>}
      </div>
      {source.error && <p className="text-xs text-danger">{source.error}</p>}
      {source.kitOutdated && (
        <p className="text-xs text-warning">
          {source.kitVersion === null
            ? `This library has no KIT_VERSION file (needs kit ${minKit}).`
            : `This library's kit is older than this console expects (kit ${source.kitVersion}, needs ${minKit})`}
        </p>
      )}
      {source.layout.length > 0 && (
        <ul className="text-xs space-y-0.5">
          {source.layout.map((f) => (
            <li key={`${f.code}:${f.path}`}>
              <CodeLink code={f.code} /> <span className="font-mono">{f.path}</span>: {LAYOUT_CODE_TEXT[f.code]}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function MissingSection({ missing }: { missing: MissingReport }) {
  const empty = missing.schedules.length === 0 && missing.campaigns.length === 0 && missing.builds.length === 0;
  return (
    <section aria-labelledby="lib-missing">
      <h3 id="lib-missing" className="text-sm font-semibold mb-2">Not in the library</h3>
      {empty ? (
        <p className="text-sm text-muted-foreground">Every schedule and campaign uses a test the library has.</p>
      ) : (
        <ul className="text-sm space-y-1">
          {missing.schedules.map((s) => (
            <li key={`s-${s.id}`}>
              <Link to="/tasks/schedules" className="text-accent hover:underline">Schedule {s.name ?? s.id}</Link>
              {' '}uses {s.testName} ({s.status})
            </li>
          ))}
          {missing.campaigns.map((c) => (
            <li key={`c-${c.id}`}>
              <Link to="/tasks/campaigns" className="text-accent hover:underline">Campaign {c.name}</Link>
              {' '}uses {c.missingTestUuids.length} {c.missingTestUuids.length === 1 ? 'test' : 'tests'} the library does not have
            </li>
          ))}
          {missing.builds.length > 0 && (
            <li className="text-muted-foreground">Build folders left from tests no source has.</li>
          )}
          {missing.builds.map((uuid) => (
            <li key={`b-${uuid}`}><span className="font-mono text-xs">{uuid}</span></li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * The card's tone. A source in error is an error. Findings about the
 * organization's own tests (the own repository, the local folder) ask for
 * attention. Findings about the main library alone (f0_library's own
 * warnings) are listed but leave the card OK (`listed`): the reader does not
 * author that library.
 */
function cardTone(report: LibraryReport | null): 'error' | 'attention' | 'listed' | 'clean' {
  if (!report) return 'clean';
  if (report.sources.some((s) => s.status === 'error')) return 'error';
  // The main library is f0_library unless the organization put its own repository there
  // (TESTS_REPO_URL): then its findings are theirs to fix. An older backend sends no flag.
  const authored = (provenance: string): boolean => provenance !== 'upstream' || report.mainIsOwn === true;
  const sourceFindings = (s: Source): boolean => s.kitOutdated || s.layout.length > 0;
  if (
    report.problems.some((p) => authored(p.source))
    || report.sources.some((s) => authored(s.provenance) && sourceFindings(s))
  ) return 'attention';
  if (report.problems.length > 0 || report.sources.some(sourceFindings)) return 'listed';
  return 'clean';
}

export function TestLibraryPanel() {
  const [report, setReport] = useState<LibraryReport | null>(null);
  const [missing, setMissing] = useState<MissingReport | null>(null);
  const [failed, setFailed] = useState(false);
  const [absent, setAbsent] = useState(false);

  useEffect(() => {
    let cancelled = false;
    browserApi.getLibraryReport().then(
      (r) => { if (!cancelled) setReport(r); },
      (err: { response?: { status?: number } }) => {
        if (cancelled) return;
        if (err?.response?.status === 404) setAbsent(true);
        else setFailed(true);
      },
    );
    browserApi.getMissingReferences().then(
      (m) => { if (!cancelled) setMissing(m); },
      () => { /* the section stays out; the report error line covers a broken backend */ },
    );
    return () => { cancelled = true; };
  }, []);

  if (absent) return null;

  const tone = cardTone(report);
  const status: IntegrationStatus = failed ? 'error' : tone === 'error' ? 'error' : tone === 'attention' ? 'warning' : 'connected';
  const statusMessage = failed ? 'Unavailable'
    : !report ? 'Loading'
    : tone === 'error' ? 'Sync failed'
    : tone === 'attention' ? 'Needs attention'
    : tone === 'listed' ? 'OK' : 'No problems';
  const labels = report ? labelsByProvenance(report.sources) : {};

  return (
    <IntegrationCard
      icon={Library}
      title="Test library"
      description="Sources, overrides and problems of the library the console reads tests from"
      status={status}
      defaultExpanded
      statusMessage={statusMessage}
    >
      <div role="region" aria-label="Test library report" tabIndex={0} className="max-h-[70vh] overflow-y-auto">
      {failed && <p className="text-sm text-danger">Could not load the library report.</p>}
      {report && (
        <div className="space-y-5">
          <section aria-labelledby="lib-sources">
            <h3 id="lib-sources" className="text-sm font-semibold mb-2">Sources</h3>
            <ol className="space-y-2">
              {report.sources.filter(shownSource).map((s, i) => <SourceItem key={`${s.kind}-${i}`} source={s} minKit={report.minKitVersion} />)}
            </ol>
          </section>

          {report.overrides.length > 0 && (
            <section aria-labelledby="lib-overrides">
              <h3 id="lib-overrides" className="text-sm font-semibold mb-2">Overrides</h3>
              <ul className="text-sm space-y-1">
                {report.overrides.map((o) => (
                  <li key={o.uuid}>
                    {o.name}: the {labels[o.winner] ?? o.winner} version is used, the {labels[o.hidden] ?? o.hidden} one is hidden
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section aria-labelledby="lib-problems">
            <h3 id="lib-problems" className="text-sm font-semibold mb-2">Problems</h3>
            {report.problems.length === 0 ? (
              <p className="text-sm text-muted-foreground">No problems</p>
            ) : (
              <ul className="space-y-3">
                {report.problems.map((p) => (
                  <li key={p.uuid} className="text-sm">
                    <div className="font-medium">{p.name} <span className="font-mono text-xs text-muted-foreground">{p.uuid}</span></div>
                    <ul className="text-xs space-y-0.5 mt-1">
                      {p.warnings.map((w) => (
                        <li key={w}><CodeLink code={w} /> {WARNING_CODE_TEXT[w]}</li>
                      ))}
                      {p.buildFailure && (
                        <li>
                          The last build failed {syncedAgo(p.buildFailure.failedAt) ?? ''}
                          {p.buildFailure.message && (
                            <pre className="mt-1 max-h-48 overflow-auto rounded-md bg-raised p-2 text-xs whitespace-pre-wrap">{p.buildFailure.message}</pre>
                          )}
                        </li>
                      )}
                    </ul>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
      {missing && <div className="mt-5"><MissingSection missing={missing} /></div>}
      </div>
    </IntegrationCard>
  );
}
