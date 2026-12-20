import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { ExecutiveSummary } from '../ExecutiveSummary';
import { ExecutionLog } from '../ExecutionLog';
import { RunStrips } from '../RunStrips';
import { TestDetail } from '../TestDetail';
import { Method } from '../Method';
import { ReportDocument } from '../../ReportDocument';
import { confirmedBasis, confirmedStagesText } from '../../lib/runs';
import { makeReport, makeRun, makeTest } from '../../__tests__/fixtures';
import { CONFIRMED_MARK, confirmedCountShort, confirmedCountText } from '@/lib/edrVendors';
import type { ExecutionReport, ReportRun, ReportRunStage } from '@/services/api/reports';

// The report says where a person's confirmation is in it: how many overrides are in effect on its
// results, and which stages of the runs it lists rest on one. The server decides both; a report
// from a server that confirms nothing carries neither and prints as it always did.

const head = { left: 'h', right: 'r' };

/** The fixture run with stage 3 confirmed as stopped by a person, and stage 1's EDR alert set aside. */
function confirmedRun(over: Partial<ReportRun> = {}): ReportRun {
  const run = makeRun(over);
  const mark: Record<number, Partial<ReportRunStage>> = {
    1: { outcome: 'unprotected', confirmed: 'not_detected' },
    3: { outcome: 'prevented', exitCode: 999, confirmed: 'prevented' },
  };
  return { ...run, stages: run.stages.map((s) => ({ ...s, ...mark[s.order] })) };
}
const withConfirmed = (over: Partial<ExecutionReport['totals']> = {}): ExecutionReport => {
  const report = makeReport({ runs: [confirmedRun(), makeRun({ completedAt: '2026-10-11T09:12:00.000Z', hostname: 'WS-OPS-022', alerts: [] })] });
  return { ...report, totals: { ...report.totals, confirmed: { overrides: 2, setAside: 1 }, ...over } };
};
const rowOf = (hostname: string) => screen.getByText(hostname).closest('tr') as HTMLElement;

describe('the count in words', () => {
  it('says runs in the period, and how many lowered a result', () => {
    expect(confirmedCountText({ overrides: 1, setAside: 0 })).toBe('1 run in this period reads as it does because a person confirmed a reading\'s proposal');
    expect(confirmedCountText({ overrides: 3, setAside: 1 })).toBe('3 runs in this period read as they do because a person confirmed a reading\'s proposal (1 lowered the result)');
    expect(confirmedCountText({ overrides: 2, setAside: 2 })).toMatch(/\(all lowered the result\)$/);
    expect(confirmedCountText({ overrides: 1, setAside: 1 })).toMatch(/\(it lowered the result\)$/);
    expect(confirmedCountText({ overrides: 1200, setAside: 0 })).toMatch(/^1,200 runs /);
  });

  it('never says the runs are in the score', () => {
    expect(confirmedCountText({ overrides: 2, setAside: 1 })).not.toMatch(/score/i);
  });

  it('has a short form for a figure beside a label', () => {
    expect(confirmedCountShort({ overrides: 1, setAside: 0 })).toBe('1 run');
    expect(confirmedCountShort({ overrides: 4, setAside: 3 })).toBe('4 runs · 3 lowered');
    // An estimate can put the part above the whole; the figure never does.
    expect(confirmedCountShort({ overrides: 1, setAside: 2 })).toBe('1 run · 1 lowered');
  });
});

describe('the stages a confirmation decided, in words', () => {
  it('names them by their number, as the kill chain and the alert labels do', () => {
    expect(confirmedStagesText(confirmedRun().stages)).toBe(`S1, S3 ${CONFIRMED_MARK}`);
    expect(confirmedStagesText(makeRun().stages)).toBeNull();
  });

  it('numbers a stage as the test does, when the run holds fewer stages than the test', () => {
    // A filtered report: only the test's third stage was fetched for this run, so it is the run's first.
    const fetched = [{ controlId: 'LB-003', order: 1, confirmed: 'prevented' }];
    const testStages = [{ controlId: 'LB-001', order: 1 }, { controlId: 'LB-002', order: 2 }, { controlId: 'LB-003', order: 3 }];
    expect(confirmedStagesText(fetched, testStages)).toBe(`S3 ${CONFIRMED_MARK}`);
    // A stage the test does not list keeps the run's own number.
    expect(confirmedStagesText(fetched, [{ controlId: 'LB-001', order: 1 }])).toBe(`S1 ${CONFIRMED_MARK}`);
  });

  it('uses the words alone for a test of one result', () => {
    expect(confirmedStagesText([{ controlId: null, order: 1, confirmed: 'detected' }])).toBe(CONFIRMED_MARK);
  });

  it('cuts a long list', () => {
    const stages = Array.from({ length: 9 }, (_, i) => ({ controlId: `C${i + 1}`, order: i + 1, confirmed: 'prevented' }));
    expect(confirmedStagesText(stages)).toBe(`S1, S2, S3, S4, S5, S6 +3 more ${CONFIRMED_MARK}`);
  });
});

describe('the report with a person\'s confirmation in it', () => {
  it('says the count on the summary page', () => {
    render(<ExecutiveSummary report={withConfirmed()} head={head} />);
    expect(screen.getByTestId('rp-confirmed-count')).toHaveTextContent(
      '2 runs in this period read as they do because a person confirmed a reading\'s proposal (1 lowered the result). See Method.',
    );
  });

  it('names the confirmed stages under the run\'s glyphs in the execution log, and in the glyphs\' own name', () => {
    render(<ExecutionLog report={withConfirmed()} head={head} />);
    const row = rowOf('WS-FIN-014');
    expect(within(row).getByTestId('rp-confirmed-stages')).toHaveTextContent(`S1, S3 ${CONFIRMED_MARK}`);
    expect(within(row).getByRole('img').getAttribute('aria-label')).toBe(
      `Unprotected (${CONFIRMED_MARK}), Protected, Prevented (${CONFIRMED_MARK}), Unprotected, Protected`,
    );
    expect(within(rowOf('WS-OPS-022')).queryByTestId('rp-confirmed-stages')).toBeNull();
  });

  it('names them under the run\'s timeline', () => {
    render(<RunStrips report={withConfirmed()} head={head} />);
    const lines = screen.getAllByTestId('rp-confirmed-stages');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toHaveTextContent(`S1, S3 ${CONFIRMED_MARK}`);
    expect(lines[0].closest('.rp-run')).toHaveTextContent('WS-FIN-014');
  });

  it('signs them in the test\'s latest result on each endpoint, with the sign spelled out under the table', () => {
    const report = withConfirmed();
    render(<TestDetail report={report} test={makeTest()} head={head} />);
    const matrix = screen.getByText('Latest result on each endpoint').closest('div') as HTMLElement;
    const row = within(matrix).getByText('WS-FIN-014').closest('tr') as HTMLElement;
    expect(within(row).getAllByLabelText(CONFIRMED_MARK)).toHaveLength(2);
    expect(within(within(matrix).getByText('WS-OPS-022').closest('tr') as HTMLElement).queryByLabelText(CONFIRMED_MARK)).toBeNull();
    expect(within(matrix).getByTestId('rp-confirmed-sign')).toHaveTextContent(`† ${CONFIRMED_MARK}`);
  });

  it('explains it on the Method page, with the count', () => {
    render(<Method head={head} confirmed={{ overrides: 2, setAside: 1 }} />);
    const text = screen.getByTestId('rp-method-confirmed').textContent ?? '';
    expect(text).toContain('Confirmed by a person.');
    expect(text).toContain('a proposal counts only once a person has confirmed it');
    expect(text).toContain('2 runs in this period read as they do');
    expect(text).toContain('which is not changed');
    expect(text).toContain('Totals and rates in this report include confirmed stages without marking them.');
    // The marks cover the runs the report lists; the count covers every result in scope.
    expect(text).toContain('Where the execution log, the run timelines and each test\'s latest results list a run');
    expect(text).toContain('also the runs and stages this report does not list');
  });

  it('explains it without a count when only a marked stage says one is there', () => {
    render(<Method head={head} confirmed={null} />);
    expect(screen.getByTestId('rp-method-confirmed').textContent).not.toMatch(/in this period|The count is/);
  });

  it('the document hands the Method page what the report holds', () => {
    expect(confirmedBasis(withConfirmed())).toEqual({ overrides: 2, setAside: 1 });
    expect(confirmedBasis(makeReport({ runs: [confirmedRun()] }))).toBeNull();
    expect(confirmedBasis(makeReport())).toBeUndefined();
    const { unmount } = render(<ReportDocument report={withConfirmed()} paper="A4" marking="None" />);
    expect(screen.getByTestId('rp-method-confirmed')).toBeInTheDocument();
    unmount();
    render(<ReportDocument report={makeReport()} paper="A4" marking="None" />);
    expect(screen.queryByTestId('rp-method-confirmed')).toBeNull();
  });
});

describe('a report with no confirmation in it', () => {
  it('says nothing about one, anywhere', () => {
    const { container } = render(<ReportDocument report={makeReport()} paper="A4" marking="None" />);
    expect(container.textContent).not.toContain(CONFIRMED_MARK);
    expect(container.textContent).not.toMatch(/confirmed a reading/);
    expect(container.querySelector('[data-testid^="rp-confirmed"], [data-testid="rp-method-confirmed"]')).toBeNull();
  });
});
