import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Loader2 } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { runReadingsApi } from '@/services/api/runReadings';
import type { OverrideDetail, ProposalCounts, ProposalDetail, ProposalJudgment, ProposalListQuery, ProposalSummary } from '@/services/api/runReadings';
import { useHasPermission } from '@/hooks/useAppRole';
import { useCurrentUser } from '@/lib/auth';
import { alertFacts, withCitations } from '@/components/readings/RunReading';
import {
  REASON_MAX, REASON_MIN, VERDICT_WORD, checkText, confirmText, countsText, effectText, proposalText, proposalsNote,
} from '@/components/readings/proposalWords';
import { OverridesCard } from '@/components/readings/Overrides';
import { ReasonForm, Segmented, at, errorText } from '@/components/readings/proposalUi';
import { cn } from '@/lib/utils';

const PAGE_SIZE = 25;

type StateFilter = ProposalListQuery['state'];
type CheckFilter = ProposalListQuery['check'];

const STATE_LABEL: Record<StateFilter, string> = { waiting: 'Waiting', reviewed: 'Judged', all: 'All' };
const CHECK_LABEL: Record<CheckFilter, string> = { all: 'Any check result', accepted: 'Passed the check', dropped: 'Did not pass' };
const JUDGMENT_WORD: Record<ProposalJudgment, string> = { right: 'Right', wrong: 'Wrong' };

function Detail({ readingId, canJudge, canConfirm, overridesKey, onJudged, onConfirmed, onClose }: {
  readingId: number; canJudge: boolean; canConfirm: boolean;
  /** Changes when an override was revoked elsewhere on the page: what this proposal says about confirming is out of date. */
  overridesKey: number;
  onJudged: () => void; onConfirmed: () => void; onClose: () => void;
}) {
  const [loaded, setLoaded] = useState<{ id: number; detail: ProposalDetail } | null>(null);
  const [failed, setFailed] = useState<number | null>(null);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  // The confirmation made here, and the state of the page's overrides when it was made: a revocation since makes it history.
  const [confirmed, setConfirmed] = useState<{ id: number; override: OverrideDetail; overridesKey: number } | null>(null);
  const [tick, setTick] = useState(0);
  const confirmedRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let current = true;
    runReadingsApi.getProposal(readingId).then(
      (detail) => {
        if (!current) return;
        // A later read (after a confirmation, a refusal or a revocation) brings only what it was made for: whether
        // the proposal can be confirmed, and whether it is still the run's latest. A judgment saved while it was on
        // its way is newer than its answer, and stays.
        setLoaded((was) => (was?.id === readingId
          ? { id: readingId, detail: { ...was.detail, confirm: detail.confirm, latest: detail.latest } }
          : { id: readingId, detail }));
        setFailed(null);
      },
      // A later read that fails leaves what is shown; only a first one has nothing to show.
      () => { if (current) setFailed(readingId); },
    );
    // An answer for a proposal that is no longer the one shown is dropped.
    return () => { current = false; };
  }, [readingId, tick, overridesKey]);

  const done = confirmed?.id === readingId && confirmed.overridesKey === overridesKey ? confirmed.override : null;
  const doneId = done?.id ?? null;
  // The form that held the focus is gone: the result takes it, so a keyboard or a screen reader lands on what happened.
  useEffect(() => {
    if (doneId !== null) confirmedRef.current?.focus();
  }, [doneId]);

  const judge = async (judgment: ProposalJudgment) => {
    setSaving(true);
    setError(null);
    try {
      const detail = await runReadingsApi.reviewProposal(readingId, judgment, note.trim());
      // A judgment's answer says nothing about confirming: what was known stays.
      setLoaded((was) => ({ id: readingId, detail: was?.id === readingId && was.detail.confirm ? { ...detail, confirm: was.detail.confirm } : detail }));
      onJudged();
    } catch (err) {
      setError(errorText(err, 'The judgment could not be saved'));
    } finally {
      setSaving(false);
    }
  };

  const confirm = async (reason: string) => {
    setConfirming(true);
    setConfirmError(null);
    try {
      const override = await runReadingsApi.confirmProposal(readingId, reason);
      setConfirmed({ id: readingId, override, overridesKey });
      // The proposal is read again: it can no longer be confirmed, and says why.
      setTick((t) => t + 1);
      onConfirmed();
    } catch (err) {
      // The server's refusal is the fact: the run changed, another person confirmed first, the store is down.
      setConfirmError(errorText(err, 'The proposal could not be confirmed'));
      // What the page knew about confirming this proposal may be what was wrong: read it again.
      setTick((t) => t + 1);
    } finally {
      setConfirming(false);
    }
  };

  const detail = loaded?.id === readingId ? loaded.detail : null;
  return (
    <Card data-testid="proposal-detail">
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <CardTitle className="text-base font-semibold">
            {detail ? `${detail.test} on ${detail.host}` : 'Proposal'}
          </CardTitle>
          <button type="button" onClick={onClose} className="text-xs text-muted-foreground hover:text-foreground">Close</button>
        </div>
      </CardHeader>
      <CardContent>
        {failed === readingId && !detail ? (
          <p role="status" className="text-sm text-muted-foreground">The proposal could not be loaded.</p>
        ) : !detail ? (
          <div className="flex items-center justify-center py-8"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
        ) : (
          <div className="space-y-4 text-sm">
            <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
              <div>
                <dt className="text-[10px] uppercase tracking-wider text-faint">Verdict by rule</dt>
                <dd className="text-foreground">{VERDICT_WORD[detail.rule_state]}</dd>
                {detail.rule_reason && <dd className="text-xs text-muted-foreground">{detail.rule_reason}</dd>}
              </div>
              <div>
                <dt className="text-[10px] uppercase tracking-wider text-faint">The reading proposes</dt>
                <dd className="text-foreground">{proposalText(detail.proposal.kind, detail.proposal.stage, detail.proposal.weaker_to)}</dd>
                <dd className="text-xs text-muted-foreground">written by a model · {detail.model} · {at(detail.read_at)}</dd>
              </div>
            </dl>

            <div
              data-testid="proposal-check"
              className={cn('rounded-md border p-2.5 text-xs', detail.check.status === 'accepted' ? 'border-border text-muted' : 'border-warning/40 text-warning')}
            >
              <p className="text-[10px] uppercase tracking-wider text-faint">The console's check</p>
              <p className="mt-1">{checkText(detail.check)}.</p>
              <p className="mt-1 text-faint">
                The check reads exit codes, times and which items are cited. It cannot tell whether an alert inside the run is about the run: that is yours to judge.
              </p>
            </div>

            {detail.proposal.reason && (
              <div>
                <p className="text-[10px] uppercase tracking-wider text-faint">The model's reason</p>
                <p className="mt-1 whitespace-pre-line text-xs leading-relaxed text-muted">{detail.proposal.reason}</p>
              </div>
            )}

            <div>
              <p className="text-[10px] uppercase tracking-wider text-faint">The model's explanation of the run</p>
              <p className="mt-1 whitespace-pre-line text-xs leading-relaxed text-muted">{withCitations(detail.explanation, detail.evidence)}</p>
              {!detail.cause_established && (
                <p className="mt-1 text-[11px] text-warning">The model could not tell from the evidence why the run did not complete.</p>
              )}
            </div>

            {detail.stages.length > 0 && (
              <div>
                <p className="text-[10px] uppercase tracking-wider text-faint">Stages, as the test reported them</p>
                <ul className="mt-1 space-y-0.5 font-mono text-xs text-muted">
                  {detail.stages.map((stage) => (
                    <li key={stage.number}>Stage {stage.number}: exit {stage.exit_code} ({stage.report.replace(/_/g, ' ')})</li>
                  ))}
                </ul>
              </div>
            )}

            <div>
              <p className="text-[10px] uppercase tracking-wider text-faint">Evidence the model was sent</p>
              <ul aria-label="Evidence" className="mt-1 space-y-1">
                {detail.evidence.map((item) => (
                  <li key={item.id}>
                    <details open={item.cited} className={cn('rounded border', item.cited ? 'border-primary/40' : 'border-border')}>
                      <summary className="cursor-pointer px-2.5 py-1.5 text-xs">
                        <span className="font-mono text-faint">{item.id}</span>{' '}
                        <span className="text-foreground">{item.title}</span>
                        {item.cited && <span className="text-primary">{' '}· cited by the proposal</span>}
                        {alertFacts(item) && (
                          <span data-testid="evidence-alert-facts" className={cn(!item.in_run || item.own_mitigation ? 'text-warning' : 'text-faint')}>
                            {' '}· {alertFacts(item)}
                          </span>
                        )}
                      </summary>
                      <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words border-t border-border p-2.5 text-[11px] text-muted">{item.text}</pre>
                    </details>
                  </li>
                ))}
              </ul>
            </div>

            <div className="border-t border-border pt-3">
              {detail.review && (
                <p data-testid="proposal-judgment" className="mb-2 text-xs text-foreground">
                  Judged {JUDGMENT_WORD[detail.review.judgment].toLowerCase()} by {detail.review.by || 'a reviewer'} · {at(detail.review.at)}
                  {detail.review.note ? `: ${detail.review.note}` : ''}
                </p>
              )}
              {!detail.latest ? (
                <p className="text-xs text-muted-foreground">This run has a later reading, made on newer evidence. This one can no longer be judged.</p>
              ) : detail.check.status === 'unknown' ? (
                <p className="text-xs text-muted-foreground">A proposal whose check could not be read cannot be judged.</p>
              ) : canJudge ? (
                <div className="space-y-2">
                  <label className="block text-xs text-muted-foreground" htmlFor="proposal-note">Note (optional)</label>
                  <textarea
                    id="proposal-note"
                    value={note}
                    maxLength={1000}
                    onChange={(e) => setNote(e.target.value)}
                    rows={2}
                    placeholder="What decided it, for whoever reads this later"
                    className="w-full resize-none rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground"
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={saving || confirming}
                      onClick={() => judge('right')}
                      className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium hover:bg-raised disabled:opacity-50"
                    >
                      The proposal is right
                    </button>
                    <button
                      type="button"
                      disabled={saving || confirming}
                      onClick={() => judge('wrong')}
                      className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium hover:bg-raised disabled:opacity-50"
                    >
                      The proposal is wrong
                    </button>
                    {saving && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
                  </div>
                  <p className="text-[11px] text-faint">
                    Your judgment is recorded with your name{detail.review ? ' and replaces the one above, note included' : ''}. It does not change the verdict or the score.
                  </p>
                </div>
              ) : null}
              {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
            </div>

            {done ? (
              <div
                ref={confirmedRef}
                tabIndex={-1}
                data-testid="proposal-confirmed"
                role="status"
                className="border-t border-border pt-3 text-xs text-foreground focus-visible:outline-none"
              >
                <p>
                  Confirmed: the run reads as {VERDICT_WORD[done.to]}, where the rules alone gave {VERDICT_WORD[done.from]}. {effectText(done.effect, true)}.
                </p>
                <p className="mt-1 text-faint">It is listed under Confirmed overrides, where it can be revoked.</p>
              </div>
            ) : detail.confirm && (
              <div data-testid="proposal-confirm" className="border-t border-border pt-3">
                <p className="text-[10px] uppercase tracking-wider text-faint">Confirming the proposal</p>
                {!detail.confirm.ok ? (
                  <p className="mt-1 text-xs text-muted-foreground">This proposal cannot be confirmed. {detail.confirm.why.replace(/\.$/, '')}.</p>
                ) : canConfirm ? (
                  <div className="mt-1 space-y-2">
                    <p className="text-xs text-warning">{confirmText(detail.confirm.from, detail.confirm.to)}</p>
                    <ReasonForm
                      id="proposal-confirm-reason"
                      label="Why you confirm it"
                      placeholder="What you checked, for whoever reads this verdict later"
                      action={`Confirm: the run reads as ${VERDICT_WORD[detail.confirm.to]}`}
                      min={REASON_MIN}
                      max={REASON_MAX}
                      busy={confirming}
                      blocked={saving}
                      onSubmit={confirm}
                    />
                  </div>
                ) : (
                  <p className="mt-1 text-xs text-muted-foreground">This proposal can be confirmed by a signed-in administrator or operator.</p>
                )}
                {confirmError && <p role="alert" className="mt-2 text-xs text-destructive">{confirmError}</p>}
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * What readings propose, for the people who judge whether each proposal is
 * right, and the overrides people confirmed from them. The proposals are
 * drawn only when the install shows them (Settings, Run readings); the
 * overrides whenever there is one on record, or the server lets a person
 * confirm. A judgment changes nothing; a confirmation changes what the run
 * reads as, and each place that offers one says so.
 */
export default function ProposalsTab({ counts, onChanged, review, confirming, counted, overrides }: {
  counts: ProposalCounts | null;
  /** A judgment, a confirmation or a revocation was recorded: the counts are out of date. */
  onChanged: () => void;
  // The three facts about the server are required: a page that forgot one would ask for a list the server refuses,
  // or say an override counts where nothing reads it.
  /** The install shows proposals to reviewers. */
  review: boolean;
  /** The server lets a person confirm a proposal (RUN_READINGS_CONFIRM=true on that install). */
  confirming: boolean;
  /** The server's rules read overrides (confirming or changing a verdict by hand is switched on): the overrides' words follow it. */
  counted: boolean;
  /** Overrides on record, from readings or by hand, revoked ones included. */
  overrides: number;
}) {
  const mayConfirm = useHasPermission('analytics:proposals:confirm');
  const { sessionKind } = useCurrentUser();
  // The server takes a confirmation or a revocation from a signed-in user only; a break-glass session is not one.
  const canConfirm = mayConfirm && sessionKind !== 'break_glass';
  const [confirmedHere, setConfirmedHere] = useState(0);
  const [revokedHere, setRevokedHere] = useState(0);
  return (
    <div className="flex flex-col gap-4">
      {review && (
        <ProposalsList
          counts={counts}
          onChanged={onChanged}
          confirming={confirming}
          canConfirm={canConfirm}
          overridesKey={revokedHere}
          onConfirmed={() => { setConfirmedHere((n) => n + 1); onChanged(); }}
        />
      )}
      {(confirming || overrides > 0 || confirmedHere > 0) && (
        <OverridesCard
          canRevoke={canConfirm}
          counted={counted}
          reloadKey={confirmedHere}
          onChanged={() => { setRevokedHere((n) => n + 1); onChanged(); }}
        />
      )}
    </div>
  );
}

function ProposalsList({ counts, onChanged, confirming, canConfirm, overridesKey, onConfirmed }: {
  counts: ProposalCounts | null; onChanged: () => void; confirming: boolean; canConfirm: boolean; overridesKey: number; onConfirmed: () => void;
}) {
  const mayJudge = useHasPermission('analytics:proposals:write');
  const { sessionKind } = useCurrentUser();
  // The server takes a judgment from a signed-in user only; a break-glass session is not one.
  const canJudge = mayJudge && sessionKind !== 'break_glass';
  const [state, setState] = useState<StateFilter>('waiting');
  const [check, setCheck] = useState<CheckFilter>('all');
  const [page, setPage] = useState(1);
  const [answer, setAnswer] = useState<{ key: string; proposals: ProposalSummary[]; total: number } | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [tick, setTick] = useState(0);

  const key = `${state}|${check}|${page}`;
  useEffect(() => {
    let current = true;
    runReadingsApi.listProposals({ state, check, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }).then(
      (result) => {
        if (!current) return;
        // The page emptied (its last proposal was judged): show the last page that has any.
        if (result.proposals.length === 0 && page > 1) {
          setPage(Math.max(1, Math.ceil(result.total / PAGE_SIZE)));
          return;
        }
        setAnswer({ key, ...result });
        setFailedKey(null);
      },
      () => { if (current) setFailedKey(key); },
    );
    return () => { current = false; };
  }, [key, state, check, page, tick]);

  const filter = <T,>(set: (next: T) => void) => (next: T) => {
    set(next);
    setPage(1);
    setSelected(null);
  };
  const loading = answer?.key !== key && failedKey !== key;
  const proposals = answer?.key === key ? answer.proposals : [];
  const total = answer?.key === key ? answer.total : 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base font-semibold">Proposals</CardTitle>
            <div className="flex flex-wrap items-center gap-2">
              <Segmented label="Judgment" value={state} options={['waiting', 'reviewed', 'all'] as const} labels={STATE_LABEL} onChange={filter(setState)} />
              <Segmented label="Check result" value={check} options={['all', 'accepted', 'dropped'] as const} labels={CHECK_LABEL} onChange={filter(setCheck)} />
            </div>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">{proposalsNote(confirming)}</p>
          {counts && (
            <ul data-testid="proposal-counts" className="mt-1 space-y-0.5 text-xs text-muted-foreground">
              {countsText(counts).map((line) => <li key={line}>{line}</li>)}
            </ul>
          )}
        </CardHeader>
        <CardContent>
          {failedKey === key ? (
            <p role="status" className="py-8 text-center text-sm text-muted-foreground">The proposals could not be loaded.</p>
          ) : loading ? (
            <div className="flex items-center justify-center py-12"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>
          ) : proposals.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              {state === 'waiting' ? 'No proposal waits for a judgment.' : 'No proposals to show.'}
            </p>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border text-left">
                      <th className="pb-2 pr-3 font-medium text-muted-foreground">Test</th>
                      <th className="pb-2 pr-3 font-medium text-muted-foreground">Host</th>
                      <th className="pb-2 pr-3 font-medium text-muted-foreground">Verdict by rule</th>
                      <th className="pb-2 pr-3 font-medium text-muted-foreground">The reading proposes</th>
                      <th className="pb-2 pr-3 font-medium text-muted-foreground">The console's check</th>
                      <th className="pb-2 pr-3 font-medium text-muted-foreground">Read</th>
                      <th className="pb-2 font-medium text-muted-foreground">Judgment</th>
                    </tr>
                  </thead>
                  <tbody>
                    {proposals.map((p) => (
                      <tr key={p.reading_id} className={cn('border-b border-border/50', selected === p.reading_id ? 'bg-raised' : 'hover:bg-raised/50')}>
                        <td className="py-2.5 pr-3">
                          <button
                            type="button"
                            aria-expanded={selected === p.reading_id}
                            onClick={() => setSelected(selected === p.reading_id ? null : p.reading_id)}
                            className="text-left font-medium text-foreground underline-offset-2 hover:underline"
                          >
                            {p.test || 'Run'}
                          </button>
                        </td>
                        <td className="py-2.5 pr-3 text-foreground">{p.host}</td>
                        <td className="py-2.5 pr-3 text-muted-foreground">{VERDICT_WORD[p.rule_state]}</td>
                        <td className="py-2.5 pr-3 text-foreground">{proposalText(p.kind, p.stage, p.weaker_to)}</td>
                        <td className={cn('py-2.5 pr-3 text-xs', p.check.status === 'accepted' ? 'text-muted-foreground' : 'text-warning')}>{checkText(p.check)}</td>
                        <td className="whitespace-nowrap py-2.5 pr-3 text-xs text-muted-foreground">{at(p.read_at)}</td>
                        <td className="py-2.5 text-xs">
                          {p.review
                            ? <span className="text-foreground">{JUDGMENT_WORD[p.review.judgment]}{p.review.by ? ` · ${p.review.by}` : ''}</span>
                            : <span className="text-muted-foreground">Waiting</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {totalPages > 1 && (
                <div className="mt-4 flex items-center justify-between border-t border-border pt-3">
                  <span className="text-xs text-muted-foreground">Page {page} of {totalPages} ({total} total)</span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      aria-label="Previous page"
                      onClick={() => { setPage((n) => Math.max(1, n - 1)); setSelected(null); }}
                      disabled={page <= 1}
                      className="rounded-md p-1.5 transition-colors hover:bg-raised disabled:cursor-not-allowed disabled:opacity-30"
                    >
                      <ChevronLeft className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      aria-label="Next page"
                      onClick={() => { setPage((n) => Math.min(totalPages, n + 1)); setSelected(null); }}
                      disabled={page >= totalPages}
                      className="rounded-md p-1.5 transition-colors hover:bg-raised disabled:cursor-not-allowed disabled:opacity-30"
                    >
                      <ChevronRight className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>

      {selected !== null && (
        <Detail
          // One instance per proposal: an answer or an error of the one before never lands on this one.
          key={selected}
          readingId={selected}
          canJudge={canJudge}
          canConfirm={canConfirm}
          overridesKey={overridesKey}
          onConfirmed={onConfirmed}
          onClose={() => setSelected(null)}
          onJudged={() => {
            // The list and the counts are read again; the proposal stays open, showing the judgment.
            setTick((t) => t + 1);
            onChanged();
          }}
        />
      )}
    </div>
  );
}
