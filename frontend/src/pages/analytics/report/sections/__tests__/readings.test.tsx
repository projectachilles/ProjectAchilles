import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { RunStrips } from '../RunStrips';
import { Method } from '../Method';
import { ReportDocument } from '../../ReportDocument';
import { readingsStatus, showsRunStrips } from '../../lib/runs';
import { makeReport, makeRun } from '../../__tests__/fixtures';
import { CAUSE_NOT_ESTABLISHED_NOTE, READING_NOTE, UNSUPPORTED_NOTE } from '@/components/readings/readingWords';
import type { ExecutionReport, ReportRunReading } from '@/services/api/reports';

// A run's reading in the report: a model's explanation, printed only when the report was asked for
// it, labelled as the model's, with the facts the console decided beside the text. A report nobody
// asked readings for prints as it always did.

const head = { left: 'h', right: 'r' };

const READING: ReportRunReading = {
  text: 'Stage 3 lost its connection [E2] while Defender raised an alert on WS-FIN-014 [E4]. A later alert followed [E5].',
  causeEstablished: true,
  unsupported: false,
  cited: [
    { id: 'E2', kind: 'stage', title: 'Stage 3: Lateral movement' },
    { id: 'E4', kind: 'alert', title: 'Defender alert on WS-FIN-014: Suspicious connection', inRun: true },
    { id: 'E5', kind: 'alert', title: 'Defender alert on WS-FIN-014: Process killed', inRun: false, ownMitigation: true },
  ],
  model: 'claude-opus-5-5',
  readAt: '2026-10-12T13:10:00.000Z',
};

function withReadings(reading: ReportRunReading | null = READING, meta: Partial<ExecutionReport['meta']> = { readings: 'included' }): ExecutionReport {
  const report = makeReport({
    runs: [makeRun({ ...(reading ? { reading } : {}) }), makeRun({ completedAt: '2026-10-11T09:12:00.000Z', hostname: 'WS-OPS-022', alerts: [] })],
  });
  return { ...report, meta: { ...report.meta, ...meta } };
}
const blockOf = (hostname: string) => screen.getAllByText(hostname).map((el) => el.closest('.rp-run')).find(Boolean) as HTMLElement;

describe('a run\'s reading under its timeline', () => {
  it('prints the text as the model\'s, with what it is not, the model and the time', () => {
    render(<RunStrips report={withReadings()} head={head} />);
    const block = within(blockOf('WS-FIN-014')).getByTestId('rp-run-reading');
    expect(block).toHaveTextContent('Reading');
    expect(block).toHaveTextContent(READING_NOTE);
    expect(block).toHaveTextContent(READING.text);
    expect(block).toHaveTextContent('claude-opus-5-5');
    expect(block).toHaveTextContent('claude-opus-5-5 · 12 Oct 2026, 13:10');
    // Only the run that has one.
    expect(within(blockOf('WS-OPS-022')).queryByTestId('rp-run-reading')).toBeNull();
    expect(screen.getAllByTestId('rp-run-reading')).toHaveLength(1);
  });

  it('says of each cited alert whether it is inside the run and whose action it was, and of no other item', () => {
    render(<RunStrips report={withReadings()} head={head} />);
    const items = within(screen.getByRole('list', { name: 'Evidence cited' })).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      'E2Stage 3: Lateral movement',
      'E4Defender alert on WS-FIN-014: Suspicious connection · inside the run',
      'E5Defender alert on WS-FIN-014: Process killed · outside the run, Achilles\' own action',
    ]);
  });

  it('says so when the console\'s own check does not support the reading, and when the cause was not established', () => {
    render(<RunStrips report={withReadings({ ...READING, unsupported: true, causeEstablished: false })} head={head} />);
    const block = screen.getByTestId('rp-run-reading');
    expect(within(block).getByTestId('rp-reading-unsupported')).toHaveTextContent(UNSUPPORTED_NOTE);
    expect(block).toHaveTextContent(CAUSE_NOT_ESTABLISHED_NOTE);
  });

  it('says neither for a reading the check supports', () => {
    render(<RunStrips report={withReadings()} head={head} />);
    const block = screen.getByTestId('rp-run-reading');
    expect(within(block).queryByTestId('rp-reading-unsupported')).toBeNull();
    expect(block).not.toHaveTextContent(CAUSE_NOT_ESTABLISHED_NOTE);
  });

  it('an alert with no word on the run reads as outside it', () => {
    render(<RunStrips report={withReadings({ ...READING, cited: [{ id: 'E4', kind: 'alert', title: 'An alert' }] })} head={head} />);
    expect(screen.getByTestId('rp-reading-facts')).toHaveTextContent('outside the run');
  });

  it('the section says what the blocks are, or that they could not be read', () => {
    const { unmount } = render(<RunStrips report={withReadings()} head={head} />);
    expect(screen.getByTestId('rp-readings-note')).toHaveTextContent('It is not a verdict and changes none.');
    unmount();
    render(<RunStrips report={withReadings(null, { readings: 'included', unavailable: ['readings'] })} head={head} />);
    expect(screen.getByTestId('rp-readings-note')).toHaveTextContent('Run readings were asked for and could not be read.');
  });
});

describe('a report nobody asked readings for', () => {
  it('prints no reading, no note and no Method paragraph', () => {
    const report = withReadings(null, {});
    render(<ReportDocument report={report} paper="A4" marking="None" />);
    expect(screen.queryByTestId('rp-run-reading')).toBeNull();
    expect(screen.queryByTestId('rp-readings-note')).toBeNull();
    expect(screen.queryByTestId('rp-method-readings')).toBeNull();
    expect(document.body.textContent).not.toMatch(/reading/i);
  });
});

describe('the Method page', () => {
  it('explains readings only in a report that prints them', () => {
    const { unmount } = render(<Method head={head} readings />);
    const text = screen.getByTestId('rp-method-readings').textContent ?? '';
    expect(text).toMatch(/a model's explanation of that run's evidence/);
    expect(text).toMatch(/a reading changes no outcome, rate or score in this report/);
    expect(text).toMatch(/can be wrong/);
    unmount();
    render(<Method head={head} />);
    expect(screen.queryByTestId('rp-method-readings')).toBeNull();
  });

  it('is part of the document when readings were asked for and the run timelines are printed', () => {
    const { unmount } = render(<ReportDocument report={withReadings()} paper="A4" marking="None" />);
    expect(screen.getByTestId('rp-method-readings')).toBeInTheDocument();
    expect(screen.getByTestId('rp-run-reading')).toBeInTheDocument();
    unmount();
    // Too many runs for the per-run pages: nothing about readings is printed.
    const many = withReadings(null, { readings: 'not_listed' });
    render(<ReportDocument report={{ ...many, totals: { ...many.totals, runs: 400 } }} paper="A4" marking="None" />);
    expect(screen.queryByTestId('rp-method-readings')).toBeNull();
    expect(screen.queryByTestId('rp-run-reading')).toBeNull();
  });
});

describe('what became of the request (the toolbar\'s line, never printed)', () => {
  it('counts the runs that have a reading', () => {
    expect(readingsStatus(withReadings())).toBe('1 of 2 runs have a reading, printed with the run timelines (Appendix B).');
    const one = withReadings();
    expect(readingsStatus({ ...one, runs: [one.runs[0]], totals: { ...one.totals, runs: 1 } }))
      .toBe('1 of 1 run has a reading, printed with the run timelines (Appendix B).');
  });

  it('says when no run has one, when they could not be read, and when the report has no per-run pages', () => {
    expect(readingsStatus(withReadings(null))).toBe('No run in this report has a reading.');
    expect(readingsStatus(withReadings(null, { readings: 'included', unavailable: ['readings'] })))
      .toBe('Run readings could not be read; the report is printed without them.');
    const many = withReadings(null, { readings: 'not_listed' });
    const big = { ...many, totals: { ...many.totals, runs: 400 } };
    expect(showsRunStrips(big)).toBe(false);
    expect(readingsStatus(big)).toMatch(/a report of more than 25 runs does not have\. Narrow the filters to print them\.$/);
    // Few runs, but the list does not hold every one of them (the count and the list are two searches):
    // no per-run pages either, and the line does not blame the number of runs.
    const included = withReadings();
    const short = { ...included, totals: { ...included.totals, runs: 3 } };
    expect(showsRunStrips(short)).toBe(false);
    expect(readingsStatus(short)).toMatch(/this report does not have: it does not list every run\. Build the report again/);
    expect(readingsStatus({ ...short, meta: { ...short.meta, readings: 'not_listed' as const } })).toBe(readingsStatus(short));
  });

  it('says so when the server was asked and did not answer the request', () => {
    const asked = withReadings(null);
    const { readings: _dropped, ...meta } = asked.meta;
    expect(readingsStatus({ ...asked, meta })).toBe('This server did not include run readings in the report.');
  });

  it('is nothing for an empty report', () => {
    const empty = withReadings(null);
    expect(readingsStatus({ ...empty, runs: [], totals: { ...empty.totals, runs: 0 } })).toBeNull();
  });
});
