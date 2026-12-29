import { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useCapabilities } from '@/hooks/useCapabilities';
import { useHasPermission } from '@/hooks/useAppRole';
import { useCurrentUser } from '@/lib/auth';
import { cn } from '@/lib/utils';
import { runReadingsApi } from '@/services/api/runReadings';
import type { ManualOptions, ManualTarget, OverrideSummary } from '@/services/api/runReadings';
import { CONFIRMED_MARK } from '@/lib/edrVendors';
import {
  REASON_MAX, REASON_MIN, SOURCE_TEXT, VERDICT_WORD, changeText, effectText, revokeNote, targetText,
} from '@/components/readings/proposalWords';
import { ReasonForm, at, errorText } from '@/components/readings/proposalUi';

const targetKey = (t: Pick<ManualTarget, 'to' | 'stage'>): string => `${t.to}:${t.stage}`;

/**
 * A run's override, where the run's verdict is shown: who set it, how, when and
 * why, with a way to revoke it; and, on an install that lets a person change a
 * verdict by hand (`manualOverrides`), the form that does. The form offers only
 * what the server proved the rules allow on the run as it is, and sends back
 * the verdict and the EDR evidence it showed: the server refuses the change if
 * either moved, so nobody makes a change they were not shown.
 *
 * Nothing at all for a run with no override on an install without the change,
 * for a user who may not read overrides, or with no run.
 */
export function RunOverride({ taskId, onChanged, listNote, className }: {
  taskId: string | null;
  /** The run's override changed: a verdict shown beside it is out of date. */
  onChanged?: () => void;
  /** Said after a change where the verdict shown comes from a list read earlier (Analytics, campaigns). */
  listNote?: string;
  className?: string;
}) {
  const { runReadings: served, manualOverrides } = useCapabilities();
  const mayRead = useHasPermission('endpoints:tasks:read', 'analytics:proposals:read');
  const mayChange = useHasPermission('analytics:verdicts:override');
  const mayRevoke = useHasPermission('analytics:proposals:confirm');
  const { sessionKind } = useCurrentUser();
  // The server takes a change or a revocation from a signed-in user only; a break-glass session is not one.
  const signedIn = sessionKind !== 'break_glass';
  const wanted = served && mayRead && taskId !== null;

  const [answer, setAnswer] = useState<{ taskId: string; override: OverrideSummary | null; counted: boolean } | null>(null);
  const [tick, setTick] = useState(0);
  const [open, setOpen] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const doneRef = useRef<HTMLParagraphElement>(null);
  // The run shown now. The panels reuse this component from run to run, so an answer to a change or a
  // revocation that arrives after another run is shown belongs to nothing on screen, and is dropped.
  const shownRef = useRef(taskId);
  useEffect(() => { shownRef.current = taskId; }, [taskId]);

  useEffect(() => {
    if (!wanted) return;
    let current = true;
    runReadingsApi.getRunOverride(taskId).then(
      (read) => { if (current) setAnswer({ taskId, ...read }); },
      // An unreadable override is no override to show; the form stays off until it is read.
      () => { if (current) setAnswer(null); },
    );
    return () => { current = false; };
  }, [wanted, taskId, tick]);

  // Another run: nothing of the last one's form stays.
  useEffect(() => {
    setOpen(false);
    setRevoking(false);
    // A revocation still under way for the last run is dropped when it answers, so it can't clear this.
    setSaving(false);
    setError(null);
    setDone(null);
  }, [taskId]);

  // The form that held the focus is gone: what happened takes it.
  useEffect(() => {
    if (done) doneRef.current?.focus();
  }, [done]);

  if (!wanted) return null;
  const loaded = answer?.taskId === taskId ? answer : null;
  const override = loaded?.override ?? null;
  // The install's rules read no override: one on record is not the run's verdict, and is not called so.
  const counted = loaded?.counted === true;
  // Only an override the rules count and that is written on the run's results is the run's verdict;
  // a pending, stale or removed one is on record and nothing more.
  const isVerdict = counted && override?.effect === 'in_effect';
  const canChange = manualOverrides && mayChange && signedIn && loaded !== null && override === null;
  if (!override && !canChange && !done) return null;

  const revoke = async (reason: string) => {
    if (!override) return;
    const forRun = taskId;
    setSaving(true);
    setError(null);
    let failed: unknown = null;
    try {
      await runReadingsApi.revokeOverride(override.id, reason);
    } catch (err) {
      failed = err;
    }
    if (shownRef.current !== forRun) return;
    setSaving(false);
    setTick((t) => t + 1);
    if (failed) {
      setError(errorText(failed, 'The override could not be revoked'));
      return;
    }
    setRevoking(false);
    setDone(`Revoked: the run reads as the rules give it again.${listNote ? ` ${listNote}` : ''}`);
    onChanged?.();
  };

  return (
    <div data-testid="run-override" className={cn('rounded-md border border-border bg-background p-2.5 text-xs', className)}>
      {override && (
        <div data-testid="run-override-line">
          <p className="text-muted">
            <span className="text-faint">
              {isVerdict ? `Verdict ${VERDICT_WORD[override.to]}, ${CONFIRMED_MARK}: ` : `Override to ${VERDICT_WORD[override.to]}, on record: `}
            </span>
            {override.source === 'manual' ? 'set' : 'confirmed'} by {override.confirmed.by || 'a person'} {SOURCE_TEXT[override.source]} on {at(override.confirmed.at)}
            {!isVerdict && <span className="text-warning"> · {effectText(override.effect, counted)}</span>}
          </p>
          <p className="mt-1 whitespace-pre-line text-foreground">{override.reason}</p>
          {mayRevoke && signedIn && !revoking && (
            <button type="button" onClick={() => { setRevoking(true); setDone(null); }} className="mt-1.5 text-accent hover:underline">
              Revoke
            </button>
          )}
          {revoking && (
            <div className="mt-2 border-t border-border pt-2">
              <ReasonForm
                id={`run-override-revoke-${override.id}`}
                label="Why the override is revoked"
                placeholder="What showed that it does not hold"
                action="Revoke the override"
                min={REASON_MIN}
                max={REASON_MAX}
                busy={saving}
                onSubmit={revoke}
              />
              <p className="mt-1.5 text-[11px] text-faint">{revokeNote(counted)}</p>
            </div>
          )}
        </div>
      )}
      {canChange && !open && (
        <button type="button" data-testid="run-override-open" onClick={() => { setOpen(true); setDone(null); }} className="text-accent hover:underline">
          Change verdict
        </button>
      )}
      {canChange && open && taskId && (
        <ChangeForm
          taskId={taskId}
          onCancel={() => setOpen(false)}
          onChanged={(forRun, made) => {
            if (shownRef.current !== forRun) return;
            setOpen(false);
            setDone(`${made.effect === 'in_effect' ? `Changed: the run reads as ${VERDICT_WORD[made.to]}.` : `Changed to ${VERDICT_WORD[made.to]}: ${effectText(made.effect, true)}.`}${listNote ? ` ${listNote}` : ''}`);
            setTick((t) => t + 1);
            onChanged?.();
          }}
        />
      )}
      {done && <p ref={doneRef} tabIndex={-1} role="status" className="mt-1.5 text-muted focus-visible:outline-none">{done}</p>}
      {error && <p role="alert" className="mt-1.5 text-destructive">{error}</p>}
    </div>
  );
}

/** The form: what the rules give now, the changes they allow, what a change does, and why. */
function ChangeForm({ taskId, onCancel, onChanged }: {
  taskId: string;
  onCancel: () => void;
  /** The change was recorded, for the run named (the panel may show another one by then). */
  onChanged: (forRun: string, made: OverrideSummary) => void;
}) {
  const [options, setOptions] = useState<ManualOptions | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [chosen, setChosen] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    runReadingsApi.getOverrideOptions(taskId).then(
      (next) => {
        if (!current) return;
        setOptions(next);
        setFailed(null);
        // A choice the run no longer allows is dropped.
        setChosen((was) => (was && next.targets.some((t) => targetKey(t) === was) ? was : null));
      },
      (err) => { if (current) setFailed(errorText(err, 'What can be changed could not be read')); },
    );
    return () => { current = false; };
  }, [taskId, tick]);

  const target = options?.targets.find((t) => targetKey(t) === chosen) ?? null;
  const submit = async (reason: string) => {
    if (!options || !target) return;
    setSaving(true);
    setError(null);
    try {
      onChanged(taskId, await runReadingsApi.changeVerdict(taskId, { from: options.from, to: target.to, stage: target.stage, evidence: options.evidence, reason }));
    } catch (err) {
      setError(errorText(err, 'The verdict could not be changed'));
      // The run may read otherwise now: what it allows is read again.
      setTick((t) => t + 1);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-testid="run-override-form" className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] uppercase tracking-wider text-faint">Change the verdict by hand</p>
        <button type="button" onClick={onCancel} className="text-muted-foreground hover:text-foreground">Cancel</button>
      </div>
      {failed && !options ? (
        <p role="status" className="text-muted-foreground">{failed}</p>
      ) : !options ? (
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      ) : (
        <>
          <p className="text-muted">
            <span className="text-faint">The rules give: </span>{VERDICT_WORD[options.from]}{options.reason ? `. ${options.reason}` : ''}
          </p>
          {options.targets.length === 0 ? (
            <p role="status" className="text-muted-foreground">{options.why ?? 'No change the rules allow is possible for this run'}</p>
          ) : (
            <>
              <fieldset>
                <legend className="text-faint">Change it to</legend>
                <div className="mt-1 space-y-1">
                  {options.targets.map((t) => (
                    <label key={targetKey(t)} className="flex items-start gap-2 text-foreground">
                      <input
                        type="radio"
                        name={`run-override-target-${taskId}`}
                        value={targetKey(t)}
                        checked={chosen === targetKey(t)}
                        onChange={() => setChosen(targetKey(t))}
                        className="mt-0.5"
                      />
                      <span>{targetText(t)}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
              {target && (
                <>
                  <p data-testid="run-override-does" className="text-[11px] text-faint">{changeText(options.from, target.to)}</p>
                  <ReasonForm
                    id={`run-override-reason-${taskId}`}
                    label="Why the verdict is changed"
                    placeholder="What you saw that the rules did not weigh, and where"
                    action="Change verdict"
                    min={REASON_MIN}
                    max={REASON_MAX}
                    busy={saving}
                    onSubmit={submit}
                  />
                </>
              )}
            </>
          )}
        </>
      )}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
  );
}
