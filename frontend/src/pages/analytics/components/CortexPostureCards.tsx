// Posture cards for the Cortex XDR analytics tab: the checks behind the
// Achilles protection score, endpoint health, prevention profiles, and the
// rules that exempt Achilles tests. All data is the local snapshot of the
// 6-hourly posture pass. Every card says how the last read of its part went.

import { useEffect, useState, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import {
  cortexAnalyticsApi,
  type CortexEndpointHealthResponse,
  type CortexExclusionFinding,
  type CortexExclusionGapReport,
  type CortexProfileList,
  type CortexProtectionScore,
} from '@/services/api/cortexAnalytics';
import type { TimeWindow } from './integrations/vendorConfig';
import {
  describeMissing,
  describeReading,
  fmt,
  noScoreReason,
  partReading,
  unscoredText,
  type PartReading,
  type PostureStatusState,
} from './cortexPostureState';

const VISIBLE_PROFILES = 25;

function Loading() {
  return (
    <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
      <Loader2 className="size-4 animate-spin" aria-hidden="true" /> Loading…
    </div>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="py-4 text-sm text-muted-foreground">{children}</p>;
}

/** The sentence on the last read; a warning unless it went well. `from`: when the data shown was read. */
function ReadingLine({ reading, hasData, from }: { reading: PartReading; hasData: boolean; from?: string }) {
  const calm = reading.state === 'loading' || (reading.state === 'ok' && hasData);
  return (
    <p className={`break-words text-xs ${calm ? 'text-muted-foreground' : 'text-warning'}`}>
      {hasData ? describeReading(reading, { from }) : describeMissing(reading)}
    </p>
  );
}

function PostureCard({ title, subtitle, children }: { title: string; subtitle: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-baseline gap-2">
          {title}
          <span className="text-xs font-normal text-muted-foreground">{subtitle}</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">{children}</CardContent>
    </Card>
  );
}

/** `load` runs again when one of `deps` changes; an answer that comes too late is dropped. */
function useLoaded<T>(load: () => Promise<T>, deps: unknown[]): T | 'loading' | 'failed' {
  const [result, setResult] = useState<T | 'loading' | 'failed'>('loading');
  useEffect(() => {
    let cancelled = false;
    setResult('loading');
    load()
      .then((r) => { if (!cancelled) setResult(r); })
      .catch(() => { if (!cancelled) setResult('failed'); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return result;
}

// ─────────────────────────────────────────────────────────────────────

interface ProtectionCardProps {
  data: CortexProtectionScore | null;
  loading: boolean;
  failed: boolean;
  status: PostureStatusState;
}

export function CortexProtectionCard({ data, loading, failed, status }: ProtectionCardProps) {
  const reading = partReading(status, 'endpoints');
  const unscored = data ? unscoredText(data) : null;
  return (
    <PostureCard
      title="Protection checks"
      subtitle="behind the Achilles protection score, which is calculated by Achilles, not by Palo Alto Networks"
    >
      {loading ? <Loading /> : failed ? <Empty>Could not load the protection score.</Empty> : (
        <>
          {data?.score != null && (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
                {data.checks.map((c) => (
                  <div key={c.id} className="rounded border border-border p-3">
                    <div className="text-xs text-muted-foreground">{c.label}</div>
                    <div className={`text-xl font-semibold ${c.passed < c.evaluated ? 'text-warning' : 'text-foreground'}`}>
                      {c.evaluated > 0
                        ? `${c.passed.toLocaleString()} of ${c.evaluated.toLocaleString()}`
                        : <span className="text-sm font-normal text-muted-foreground">Not reported</span>}
                    </div>
                  </div>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">
                Endpoints that pass, of those that report the value. The score is the share of endpoints that pass every
                check they report.
              </p>
              {unscored && <p className="text-xs text-warning">{unscored}</p>}
            </>
          )}
          {data && data.score === null && <Empty>{noScoreReason(data)}</Empty>}
          <ReadingLine reading={reading} hasData={data !== null} from={data?.timestamp} />
        </>
      )}
    </PostureCard>
  );
}

// ─────────────────────────────────────────────────────────────────────

export function CortexEndpointHealthCard({ refreshKey, status }: { refreshKey: number; status: PostureStatusState }) {
  const data = useLoaded<CortexEndpointHealthResponse>(() => cortexAnalyticsApi.getEndpointHealth(30), [refreshKey]);
  const latest = typeof data === 'string' ? null : data.latest;
  const c = latest?.counts;
  const tiles: Array<[label: string, count: number | null | undefined, warn: boolean]> = [
    ['Endpoints', c?.total, false],
    ['Connected', c?.connected, false],
    ['Disconnected', c?.disconnected, false],
    ['Connection lost', c?.lost, true],
    ['Partially protected', c?.partially_protected, true],
    ['Unprotected', c?.unprotected, true],
    ['Content outdated', c?.content_outdated, true],
    ['Isolated', c?.isolated, true],
  ];

  return (
    <PostureCard title="Endpoint health" subtitle="as Cortex XDR reports it, without uninstalled endpoints">
      {data === 'loading' ? <Loading /> : data === 'failed' ? <Empty>Could not load endpoint health.</Empty> : (
        <>
          {c && c.total === 0 && <Empty>Cortex XDR lists no endpoints.</Empty>}
          {c && c.total > 0 && (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-8" role="group" aria-label="Endpoint health counts">
              {tiles.map(([label, n, warn]) => (
                <div key={label} className="rounded border border-border p-3">
                  <div className="text-xs text-muted-foreground">{label}</div>
                  {n == null
                    ? <div className="text-sm text-muted-foreground">not reported</div>
                    : <div className={`text-xl font-semibold ${warn && n > 0 ? 'text-warning' : 'text-foreground'}`}>{n.toLocaleString()}</div>}
                </div>
              ))}
            </div>
          )}
          <ReadingLine reading={partReading(status, 'endpoints')} hasData={latest !== null} from={latest?.timestamp} />
        </>
      )}
    </PostureCard>
  );
}

// ─────────────────────────────────────────────────────────────────────

export function CortexProfilesTable({ refreshKey, status }: { refreshKey: number; status: PostureStatusState }) {
  const data = useLoaded<CortexProfileList>(() => cortexAnalyticsApi.getProfiles(), [refreshKey]);
  const [expanded, setExpanded] = useState(false);
  const items = typeof data === 'string' ? [] : data.items;
  const hidden = items.length - VISIBLE_PROFILES;

  return (
    <PostureCard title="Prevention profiles" subtitle="as configured in Cortex XDR">
      {data === 'loading' ? <Loading /> : data === 'failed' ? <Empty>Could not load the prevention profiles.</Empty> : (
        <>
          {data.state === 'ok' && items.length === 0 && <Empty>Cortex XDR lists no prevention profiles.</Empty>}
          {items.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[36rem] text-sm">
                <thead className="border-b border-border text-left text-xs uppercase text-muted-foreground">
                  <tr><th className="p-2">Profile</th><th className="p-2">Platform</th><th className="p-2">Default</th><th className="p-2">Usage count</th><th className="p-2">Modified</th></tr>
                </thead>
                <tbody>
                  {(expanded ? items : items.slice(0, VISIBLE_PROFILES)).map((p) => (
                    <tr key={p.profile_id} className="border-b border-border/50 align-top">
                      <td className="break-words p-2 font-medium text-foreground">{p.name ?? p.profile_id}</td>
                      <td className="p-2 text-xs">{p.platform ?? '—'}</td>
                      <td className="p-2 text-xs">{p.is_default === null ? '—' : p.is_default ? 'Yes' : 'No'}</td>
                      <td className="p-2 text-xs">{p.usage_count === null ? '—' : p.usage_count.toLocaleString()}</td>
                      <td className="p-2 text-xs">{p.modified_at ? fmt(p.modified_at) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {hidden > 0 && (
            <Button type="button" size="sm" variant="outline" onClick={() => setExpanded((e) => !e)}>
              {expanded ? 'Show fewer' : `Show ${hidden} more profiles`}
            </Button>
          )}
          {/* The answer carries its own state; the status adds when the read was. */}
          <ReadingLine
            reading={{ at: partReading(status, 'profiles').at, state: data.state, error: data.error }}
            // Read well, an empty list is an answer; otherwise it is nothing to show.
            hasData={data.state === 'ok' || items.length > 0}
          />
        </>
      )}
    </PostureCard>
  );
}

// ─────────────────────────────────────────────────────────────────────

const KIND_LABELS: Record<CortexExclusionFinding['kind'], string> = {
  certificate_trust: 'Achilles certificate trusted',
  folder_exclusion: 'Achilles folder exempt',
  agent_exclusion: 'Achilles agent exempt',
};

/** The coded notes; every other note is a sentence of the backend, shown as it is. */
const NOTE_CODES: Record<string, string> = {
  cert_unavailable: 'Achilles has no active signing certificate here, so rules that trust it could not be recognized.',
  cert_thumbprint_unchecked:
    "A rule names a certificate by a thumbprint that Achilles can't compare. Check in Cortex XDR whether it is the Achilles signing certificate.",
};

const RULE_PARTS = [
  { key: 'prevention_rules', label: 'Prevention rules' },
  { key: 'legacy_exceptions', label: 'Legacy exceptions' },
  { key: 'endpoints', label: 'Endpoints' },
] as const;

const STATE_WORDS: Record<PartReading['state'], string> = {
  ok: 'read',
  not_available: 'not available',
  refused: 'refused',
  error: 'failed',
  not_read: 'not read yet',
  loading: '…',
  unknown: 'last read unknown',
};

function Finding({ finding }: { finding: CortexExclusionFinding }) {
  // A mention or a rule with further conditions may not cover the tests at all.
  const certain = finding.source === 'prevention_rule' && finding.narrowed_by.length === 0;
  return (
    <li className={`rounded border p-3 text-sm ${certain ? 'border-danger/40 bg-danger-dim' : 'border-warning/40 bg-warning-dim'}`}>
      <div className={`flex flex-wrap gap-x-2 text-xs uppercase ${certain ? 'text-danger' : 'text-warning'}`}>
        <span className="font-semibold">{certain ? 'Critical' : 'Check'}</span>
        <span>{KIND_LABELS[finding.kind] ?? finding.kind}</span>
      </div>
      <div className="break-words font-medium text-foreground">
        {finding.name}
        <span className="font-normal text-muted-foreground">
          {` · ${finding.source === 'legacy_exception' ? 'legacy exception' : 'prevention rule'}`}
          {finding.scope ? ` · ${finding.scope}` : ''}
        </span>
      </div>
      {finding.value && <div className="break-all font-mono text-xs">{finding.value}</div>}
      <div className="mt-1 text-xs text-muted-foreground">{finding.detail}</div>
    </li>
  );
}

interface ExclusionGapCardProps {
  window: TimeWindow;
  windowLabel: string;
  refreshKey: number;
  status: PostureStatusState;
}

/** What can keep Cortex XDR from acting on the tests: rules, exceptions, and the missed tests a rule covers. */
export function CortexExclusionGapCard({ window, windowLabel, refreshKey, status }: ExclusionGapCardProps) {
  const data = useLoaded<CortexExclusionGapReport>(() => cortexAnalyticsApi.getExclusionGaps(window), [window, refreshKey]);
  const loaded = typeof data === 'string' ? null : data;
  // With a part unread, an empty list says nothing: only the notes speak.
  const allRead = loaded !== null && loaded.notes.every((n) => n in NOTE_CODES);
  // The backend lists no missed test under a rule with further conditions.
  const allCertain = loaded !== null && loaded.critical.every((f) => f.narrowed_by.length === 0);

  return (
    <PostureCard title="Rules that exempt Achilles tests" subtitle="disabled prevention rules and legacy exceptions">
      {data === 'loading' && <Loading />}
      {data === 'failed' && <Empty>Could not load this check.</Empty>}
      {loaded && (
        <>
          {loaded.notes.map((n) => <p key={n} className="text-sm text-warning">{NOTE_CODES[n] ?? n}</p>)}
          {loaded.critical.length > 0 && (
            <ul className="space-y-2" aria-label="Rules and exceptions found">
              {loaded.critical.map((f, i) => <Finding key={`${f.source}-${f.name}-${f.kind}-${i}`} finding={f} />)}
            </ul>
          )}
          {loaded.critical.length === 0 && allRead && (
            <Empty>
              No rule or exception that covers Achilles was recognized. Achilles doesn't recognize every way to write a
              path, so this does not prove that there is none.
            </Empty>
          )}
          {loaded.gaps.length > 0 && (
            <div className="space-y-1">
              <h4 className="text-sm font-medium">Missed tests that a rule covers, {windowLabel}</h4>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[40rem] text-sm">
                  <thead className="border-b border-border text-left text-xs uppercase text-muted-foreground">
                    <tr><th className="p-2">Test</th><th className="p-2">Host</th><th className="p-2">Path</th><th className="p-2">Last run</th><th className="p-2">Rule</th></tr>
                  </thead>
                  <tbody>
                    {loaded.gaps.map((g) => (
                      <tr key={`${g.testUuid}-${g.hostname}-${g.rule}`} className="border-b border-border/50 align-top">
                        <td className="p-2 font-mono text-xs" title={g.testUuid}>{g.testUuid.slice(0, 8)}</td>
                        <td className="p-2">{g.hostname}</td>
                        <td className="break-all p-2 font-mono text-xs">{g.path}</td>
                        <td className="p-2 text-xs">{fmt(g.lastRunAt)}</td>
                        <td className="break-words p-2 text-xs">{g.rule}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
          {loaded.gaps.length === 0 && allRead && allCertain && (
            <p className="text-sm text-muted-foreground">No missed test in this range ({windowLabel}) is covered by a recognized rule.</p>
          )}
          <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
            {RULE_PARTS.map(({ key, label }) => {
              const { state, at } = partReading(status, key);
              return (
                <div key={key} className="flex gap-1.5">
                  <dt>{label}</dt>
                  <dd className={state === 'ok' || state === 'loading' ? '' : 'text-warning'}>{STATE_WORDS[state]}{at ? ` ${fmt(at)}` : ''}</dd>
                </div>
              );
            })}
          </dl>
        </>
      )}
    </PostureCard>
  );
}
