import type { ExecutionReport, StageOutcome } from '@/services/api/reports';
import { OUTCOME_LABEL } from '../lib/outcomes';
import { GlyphIcon } from '../diagrams/StageGlyph';
import { Sheet, type SheetHead } from './Sheet';
import { CONFIRMED_MARK, EDR_VENDOR_KEYS, confirmedCountText, findEdrVendor, type ConfirmedCount } from '@/lib/edrVendors';
import { fmtDateTime, tzName } from '../lib/format';
import type { RunVersionsBasis } from '../lib/runs';
import { VERSION_STATE_LABEL } from '../../components/executions/versionLabels';

const DEFINITIONS: [StageOutcome, string][] = [
  ['protected', 'The test exited 105, 126 or 127: the security stack blocked or quarantined it.'],
  ['prevented', 'The stage ended with an error code and the EDR\'s own alert on it carried a confirmed block, kill or quarantine. A stage that exited 101 is never Prevented.'],
  ['detected', 'The stage exited 101, or ended with an error code, and an EDR alert names this stage but did not stop it.'],
  ['unprotected', 'The stage ran and nothing stopped or detected it. Dark red marks exfiltration and impact stages.'],
  ['inconclusive', 'The test could not reach a verdict (for example exit 200, 259, 260 or 999) and no EDR alert names the stage. Excluded from rates.'
    + ' An error-coded stage that an EDR alert names is Detected instead, or Prevented when its own alert carried a confirmed action; both count in the rates.'],
];

const quoted = (state: keyof typeof VERSION_STATE_LABEL) => `“${VERSION_STATE_LABEL[state]}”`;
const COMMIT_SENTENCE = 'The commit under each run\'s completion time is the version of the test that ran.';

/** The Method page's version sentence for what the runs carry. */
function versionsText({ basis, generatedAt, tz }: { basis: RunVersionsBasis; generatedAt: string; tz: string }): string {
  switch (basis) {
    case 'compared':
      return `${COMMIT_SENTENCE} ${quoted('current')} and ${quoted('older')} compare it with the test library synced on this console`
        + ` when this report was generated (${fmtDateTime(generatedAt, tz)} ${tzName(generatedAt, tz)}).`
        + ` ${quoted('unknown')} means it could not be compared; ${quoted('not_recorded')} means the run predates version recording.`;
    case 'not_compared':
      return `${COMMIT_SENTENCE} Versions could not be compared with the test library when this report was generated.`;
    case 'not_recorded':
      return `${quoted('not_recorded')} under a run's completion time means the run predates version recording.`;
  }
}

/**
 * `edrVendors` is meta.edrVendors: the sources and alert-window text name only configured vendors, and are omitted when there are none.
 * `versions` is set when the runs carry test versions: which sentence they need (runVersionsBasis) and the report's
 * generation time, which the version states compare as of.
 * `confirmed` is set when a person's confirmation is in the report: the count of overrides in effect
 * on the results in scope (null when only marked stages say so). Absent, the page says nothing about it.
 * `readings` is true when the report was asked for run readings and prints its run timelines.
 */
export function Method({ head, edrVendors = [...EDR_VENDOR_KEYS], versions, confirmed, readings = false }: {
  head: SheetHead;
  edrVendors?: ExecutionReport['meta']['edrVendors'];
  versions?: { basis: RunVersionsBasis; generatedAt: string; tz: string };
  confirmed?: ConfirmedCount | null;
  readings?: boolean;
}) {
  const edr = edrVendors.length > 0;
  return (
    <Sheet label="Method" head={head}>
      <h2 className="rp-h2">Method</h2>
      <dl className="rp-defs">
        {DEFINITIONS.map(([o, text]) => (
          <div key={o}>
            <dt><GlyphIcon outcome={o} />{OUTCOME_LABEL[o]}</dt>
            <dd>{text}</dd>
          </div>
        ))}
      </dl>
      <div className="rp-notice">
        <p><b>Defense Score</b> is the dashboard's number for the same filters: conclusive results only, a bundle on an endpoint counts as protected when any of its stages is protected or detected, and accepted risks are excluded.</p>
        <p><b>Stage protection rate</b> is every other percentage in this report: protected, prevented or detected stage results divided by conclusive stage results. Skipped bundle stages (exit 0) are not results.</p>
        <p><b>Stage coverage of attack chains</b> counts the latest run of each multi-stage test on each endpoint in the period, like the dashboard card, not every run; when the period is longer than 365 days, it looks at the last 365 days only. A stage is caught when it was blocked, or when an EDR alert names that stage. A chain that ran every stage and had exactly one caught rests on a single stage; when its other stages did not run, its depth was not tested. Runs the EDR stopped before any stage ran are not counted.</p>
        <p>
          <b>Sources.</b> Stage results come from the ProjectAchilles agent.
          {edr && ` EDR alerts come from ${edrVendors.map((v) => findEdrVendor(v)?.productName ?? v).join(' and ')}, matched to a run by test binary, endpoint and a window from 5 minutes before to 30 minutes after the run completed.`}
        </p>
        {versions && <p><b>Test versions.</b> {versionsText(versions)}</p>}
        {confirmed !== undefined && (
          <p data-testid="rp-method-confirmed">
            <b>Confirmed by a person.</b> A model reads each run beside the rules and can propose a different result; a proposal counts only once a
            person has confirmed it in the console, with a written reason. A confirmed stage is counted like any other of its outcome: stopped by a
            control (Prevented), alerted on (Detected), or with an EDR's action or alert set aside (so the stage reads lower than the EDR's own
            record, which is not changed).
            {confirmed && ` ${confirmedCountText(confirmed)}.`}
            {` Where the execution log, the run timelines and each test's latest results list a run, they name its stages whose outcome rests on a confirmation (“${CONFIRMED_MARK}”).`}
            {confirmed && ' The count is of every result in scope, also the runs and stages this report does not list.'}
            {' '}A confirmed alert about a multi-stage run as a whole changes the Defense Score and no single stage, so no stage is marked for it.
            Totals and rates in this report include confirmed stages without marking them.
          </p>
        )}
        {readings && (
          <p data-testid="rp-method-readings">
            <b>Run readings.</b> Where a run timeline carries a reading, it is a model's explanation of that run's evidence: the test's output,
            its stage results and the EDR alerts on the endpoint around the run. It is written after the run and stands beside the verdict, which
            the rules above alone decide: a reading changes no outcome, rate or score in this report. A reading's text is the model's and can
            be wrong. After each alert a reading cites, the report says whether the console found the alert inside the run and whether the action
            on it was Achilles' own; where the console's own check of the evidence does not support what a reading concludes, the report says so.
            A run without a reading has none yet, or was not one a reading is made for.
          </p>
        )}
        <p>
          <b>Limits.</b> Stages within a run are not timed individually; every stage carries the run's completion time.
          {edr && ' Alerts raised more than 5 minutes before a long run completed can fall outside the window, as in the console.'}
          {' '}Archived executions are not included.
        </p>
      </div>
    </Sheet>
  );
}
