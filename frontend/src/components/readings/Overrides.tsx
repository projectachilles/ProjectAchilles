import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Loader2 } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { runReadingsApi } from '@/services/api/runReadings';
import type { OverrideDetail, OverrideListQuery, OverrideSummary } from '@/services/api/runReadings';
import { alertFacts } from '@/components/readings/RunReading';
import { REASON_MAX, REASON_MIN, VERDICT_WORD, effectText, overridesNote, proposalText, revokeNote } from '@/components/readings/proposalWords';
import { ReasonForm, Segmented, at, errorText } from '@/components/readings/proposalUi';
import { cn } from '@/lib/utils';

const PAGE_SIZE = 25;

type StateFilter = OverrideListQuery['state'];
const STATE_LABEL: Record<StateFilter, string> = { active: 'Not revoked', revoked: 'Revoked', all: 'All' };

/** `Detected to Prevented`, the change an override makes. */
const change = (o: Pick<OverrideSummary, 'from' | 'to'>): string => `${VERDICT_WORD[o.from]} to ${VERDICT_WORD[o.to]}`;

/** An override that is on record and not changing the run's verdict is told apart from one that is. */
const standingClass = (o: Pick<OverrideSummary, 'effect'>, confirming: boolean): string =>
  o.effect === 'in_effect' && confirming ? 'text-foreground'
    : confirming && (o.effect === 'stale' || o.effect === 'pending' || o.effect === 'removing') ? 'text-warning' : 'text-muted-foreground';

function Detail({ id, canRevoke, confirming, onRevoked, onRefused, onClose }: {
  id: number; canRevoke: boolean; confirming: boolean;
  onRevoked: () => void;
  /** The server refused the revocation: what the list shows may be what was wrong. */
  onRefused: () => void;
  onClose: () => void;
}) {
  const [loaded, setLoaded] = useState<OverrideDetail | null>(null);
  const [failed, setFailed] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [revokedHere, setRevokedHere] = useState(false);
  const revokedRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let current = true;
    runReadingsApi.getOverride(id).then(
      (detail) => {
        if (!current) return;
        setLoaded(detail);
        setFailed(null);
      },
      // A later read that fails leaves what is shown; only a first one has nothing to show.
      () => { if (current) setFailed(id); },
    );
    // An answer for an override that is no longer the one shown is dropped.
    return () => { current = false; };
  }, [id, tick]);

  // The form that held the focus is gone: the record of the revocation takes it.
  useEffect(() => {
    if (revokedHere) revokedRef.current?.focus();
  }, [revokedHere]);

  const revoke = async (reason: string) => {
    setSaving(true);
    setError(null);
    try {
      setLoaded(await runReadingsApi.revokeOverride(id, reason));
      setRevokedHere(true);
      onRevoked();
    } catch (err) {
      setError(errorText(err, 'The override could not be revoked'));
      // Another person may have revoked it first: the override and the list are read again.
      setTick((t) => t + 1);
      onRefused();
    } finally {
      setSaving(false);
    }
  };

  const detail = loaded?.id === id ? loaded : null;
  const snapshot = detail?.snapshot ?? null;
  return (
    <Card data-testid="override-detail">
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <CardTitle className="text-base font-semibold">{detail ? `${detail.test} on ${detail.host}` : 'Confirmed override'}</CardTitle>
          <button type="button" onClick={onClose} className="text-xs text-muted-foreground hover:text-foreground">Close</button>
        </div>
      </CardHeader>
      <CardContent>
        {failed === id && !detail ? (
          <p role="status" className="text-sm text-muted-foreground">The override could not be loaded.</p>
        ) : !detail ? (
          <div className="flex items-center justify-center py-8"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
        ) : (
          <div className="space-y-4 text-sm">
            <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
              <div>
                <dt className="text-[10px] uppercase tracking-wider text-faint">What was confirmed</dt>
                <dd className="text-foreground">{proposalText(detail.kind, detail.stage)}</dd>
                <dd className="text-xs text-muted-foreground">The run reads as {VERDICT_WORD[detail.to]}, where the rules alone gave {VERDICT_WORD[detail.from]}.</dd>
              </div>
              <div>
                <dt className="text-[10px] uppercase tracking-wider text-faint">Standing</dt>
                <dd data-testid="override-standing" className={standingClass(detail, confirming)}>{effectText(detail.effect, confirming)}</dd>
              </div>
            </dl>

            <div>
              <p className="text-[10px] uppercase tracking-wider text-faint">Confirmed by {detail.confirmed.by || 'a person'} · {at(detail.confirmed.at)}</p>
              <p className="mt-1 whitespace-pre-line text-xs leading-relaxed text-foreground">{detail.reason}</p>
            </div>

            {detail.revoked && (
              <div ref={revokedRef} tabIndex={-1} role="status" data-testid="override-revoked" className="focus-visible:outline-none">
                <p className="text-[10px] uppercase tracking-wider text-faint">Revoked by {detail.revoked.by || 'a person'} · {at(detail.revoked.at)}</p>
                <p className="mt-1 whitespace-pre-line text-xs leading-relaxed text-foreground">{detail.revoked.reason}</p>
              </div>
            )}

            {!snapshot ? (
              <p className="text-xs text-muted-foreground">What the person was shown when confirming cannot be read back.</p>
            ) : (
              <div className="space-y-3 rounded-md border border-border p-2.5">
                <p className="text-[10px] uppercase tracking-wider text-faint">
                  What the person was shown · reading written by a model · {snapshot.model} · {at(snapshot.read_at)}
                </p>
                {snapshot.rule_reason && (
                  <p className="text-xs text-muted"><span className="text-faint">Verdict by rule: </span>{snapshot.rule_reason}</p>
                )}
                {snapshot.proposal.reason && (
                  <p className="whitespace-pre-line text-xs leading-relaxed text-muted"><span className="text-faint">The model's reason: </span>{snapshot.proposal.reason}</p>
                )}
                {snapshot.explanation && (
                  <p className="whitespace-pre-line text-xs leading-relaxed text-muted"><span className="text-faint">The model's explanation: </span>{snapshot.explanation}</p>
                )}
                {snapshot.stages.length > 0 && (
                  <ul className="space-y-0.5 font-mono text-xs text-muted">
                    {snapshot.stages.map((stage) => (
                      <li key={stage.number}>Stage {stage.number}: exit {stage.exit_code} ({stage.report.replace(/_/g, ' ')})</li>
                    ))}
                  </ul>
                )}
                <ul aria-label="Cited evidence" className="space-y-1">
                  {snapshot.evidence.map((item) => (
                    <li key={item.id}>
                      <details className="rounded border border-border">
                        <summary className="cursor-pointer px-2.5 py-1.5 text-xs">
                          <span className="font-mono text-faint">{item.id}</span>{' '}
                          <span className="text-foreground">{item.title}</span>
                          {alertFacts(item) && (
                            <span className={cn(!item.in_run || item.own_mitigation ? 'text-warning' : 'text-faint')}>{' '}· {alertFacts(item)}</span>
                          )}
                        </summary>
                        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words border-t border-border p-2.5 text-[11px] text-muted">{item.text}</pre>
                      </details>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {!detail.revoked && canRevoke && (
              <div className="border-t border-border pt-3">
                <ReasonForm
                  id="override-revoke-reason"
                  label="Why the override is revoked"
                  placeholder="What showed that the confirmation does not hold"
                  action="Revoke the override"
                  min={REASON_MIN}
                  max={REASON_MAX}
                  busy={saving}
                  onSubmit={revoke}
                />
                <p className="mt-2 text-[11px] text-faint">{revokeNote(confirming)}</p>
              </div>
            )}
            {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * The confirmed overrides of the organization: which runs read differently
 * from what the rules give because a person confirmed a reading's proposal,
 * who confirmed each and why, and the way to revoke one. Shown whether or not
 * the install still shows proposals or lets anyone confirm: an override that
 * exists stays findable and revocable.
 */
export function OverridesCard({ canRevoke, confirming, reloadKey, onChanged }: {
  /** A signed-in user with the permission to confirm; a break-glass session is not one. */
  canRevoke: boolean;
  /** The server lets a person confirm a proposal (RUN_READINGS_CONFIRM=true), and so reads overrides: else they are a record only. */
  confirming: boolean;
  /** Changes when something outside the card confirmed a proposal: the list is read again. */
  reloadKey: number;
  /** An override was revoked: the page's counts are out of date. */
  onChanged: () => void;
}) {
  const [state, setState] = useState<StateFilter>('active');
  const [page, setPage] = useState(1);
  const [answer, setAnswer] = useState<{ key: string; overrides: OverrideSummary[]; total: number } | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [tick, setTick] = useState(0);

  const key = `${state}|${page}`;
  useEffect(() => {
    let current = true;
    runReadingsApi.listOverrides({ state, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }).then(
      (result) => {
        if (!current) return;
        // The page emptied (its last override was revoked): show the last page that has any.
        if (result.overrides.length === 0 && page > 1) {
          setPage(Math.max(1, Math.ceil(result.total / PAGE_SIZE)));
          return;
        }
        setAnswer({ key, ...result });
        setFailedKey(null);
      },
      () => { if (current) setFailedKey(key); },
    );
    return () => { current = false; };
  }, [key, state, page, tick, reloadKey]);

  const loading = answer?.key !== key && failedKey !== key;
  // A later read that fails (after a revocation) leaves the list as it was; only a first one has nothing to show.
  const unreadable = failedKey === key && answer?.key !== key;
  const overrides = answer?.key === key ? answer.overrides : [];
  const total = answer?.key === key ? answer.total : 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="flex flex-col gap-4">
      <Card data-testid="overrides-card">
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base font-semibold">Confirmed overrides</CardTitle>
            <Segmented
              label="Overrides shown"
              value={state}
              options={['active', 'revoked', 'all'] as const}
              labels={STATE_LABEL}
              onChange={(next) => { setState(next); setPage(1); setSelected(null); }}
            />
          </div>
          <p className="mt-2 text-xs text-muted-foreground">{overridesNote(confirming)}</p>
        </CardHeader>
        <CardContent>
          {unreadable ? (
            <p role="status" className="py-8 text-center text-sm text-muted-foreground">The overrides could not be loaded.</p>
          ) : loading ? (
            <div className="flex items-center justify-center py-12"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>
          ) : overrides.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              {state === 'active' ? 'No override is on record that was not revoked.' : 'No overrides to show.'}
            </p>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border text-left">
                      <th className="pb-2 pr-3 font-medium text-muted-foreground">Test</th>
                      <th className="pb-2 pr-3 font-medium text-muted-foreground">Host</th>
                      <th className="pb-2 pr-3 font-medium text-muted-foreground">Change</th>
                      <th className="pb-2 pr-3 font-medium text-muted-foreground">Confirmed</th>
                      <th className="pb-2 font-medium text-muted-foreground">Standing</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overrides.map((o) => (
                      <tr key={o.id} className={cn('border-b border-border/50', selected === o.id ? 'bg-raised' : 'hover:bg-raised/50')}>
                        <td className="py-2.5 pr-3">
                          <button
                            type="button"
                            aria-expanded={selected === o.id}
                            onClick={() => setSelected(selected === o.id ? null : o.id)}
                            className="text-left font-medium text-foreground hover:underline"
                          >
                            {o.test || 'Unnamed test'}
                          </button>
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-xs text-muted">{o.host}</td>
                        <td className="py-2.5 pr-3 text-xs text-foreground">{change(o)}</td>
                        <td className="py-2.5 pr-3 text-xs text-muted-foreground">{o.confirmed.by || 'a person'} · {at(o.confirmed.at)}</td>
                        <td className={cn('py-2.5 text-xs', standingClass(o, confirming))}>{effectText(o.effect, confirming)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {totalPages > 1 && (
                <div className="mt-3 flex items-center justify-end gap-2 text-xs text-muted-foreground">
                  <button type="button" aria-label="Previous page of overrides" disabled={page <= 1} onClick={() => setPage(page - 1)} className="rounded p-1 hover:bg-raised disabled:opacity-40">
                    <ChevronLeft className="h-4 w-4" />
                  </button>
                  <span>Page {page} of {totalPages}</span>
                  <button type="button" aria-label="Next page of overrides" disabled={page >= totalPages} onClick={() => setPage(page + 1)} className="rounded p-1 hover:bg-raised disabled:opacity-40">
                    <ChevronRight className="h-4 w-4" />
                  </button>
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>
      {selected !== null && (
        <Detail
          key={selected}
          id={selected}
          canRevoke={canRevoke}
          confirming={confirming}
          onRevoked={() => { setTick((t) => t + 1); onChanged(); }}
          onRefused={() => setTick((t) => t + 1)}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  );
}
