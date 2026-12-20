import { describe, it, expect } from 'vitest';
import { buildFinishedEmail } from '../render.js';
import type { FinishedEmailData } from '../render.js';
import type { FinishedFindings, ItemBase } from '../finishedFindings.js';

const item = (testName: string, hosts: string[], techniques: string[] = [], hostCount = hosts.length): ItemBase => ({
  testUuid: `uuid-${testName.replace(/\W+/g, '-').toLowerCase()}`, testName, hosts, hostCount, techniques,
});

function fixture(): FinishedFindings {
  return {
    tests: 6, hosts: 14, pairs: 31,
    newlyUnprotected: {
      pairs: 2, more: 0,
      items: [
        {
          ...item('Ransomware chain', ['SRV-03'], ['T1486']),
          previousState: 'protected', previousAt: '2026-12-07T10:00:00Z', previousHostCount: 1, stagesRan: 6,
          advice: { techniqueId: 'T1486', excerpt: 'Enable controlled folder access for user data folders.' },
        },
        {
          ...item('Scheduled task persistence', ['WS-031'], ['T1053.005']),
          previousState: 'detected', previousAt: '2026-12-07T10:00:00Z', previousHostCount: 1, stagesRan: null,
          advice: { techniqueId: 'T1053.005', excerpt: null },
        },
      ],
    },
    stillUnprotected: {
      pairs: 5, more: 0,
      items: [
        { ...item('Credential dumping (LSASS)', ['WS-014', 'WS-022', 'WS-027', 'WS-040'], ['T1003.001']), since: '2026-11-12T10:00:00Z', sinceBounded: false },
        { ...item('UAC bypass (fodhelper)', ['LAB-02'], ['T1548.002']), since: '2026-12-05T10:00:00Z', sinceBounded: true },
      ],
    },
    firstResult: { pairs: 1, more: 0, items: [item('New test', ['WS-001'])] },
    fixed: {
      pairs: 3, more: 0,
      items: [{ ...item('PowerShell download cradle', ['WS-009', 'WS-014', 'WS-018']), state: 'prevented', edr: 'Microsoft Defender' }],
    },
    noResult: {
      pairs: 3, more: 0,
      items: [
        { ...item('Ransomware chain', ['WS-009', 'WS-011']), state: 'error', reason: 'ended with an error' },
        { ...item('Ransomware chain', ['LAP-07']), state: 'notRun', reason: 'offline for the whole window' },
      ],
    },
    hygiene: {
      pairs: 2, more: 0,
      items: [
        { testName: 'Baseline hygiene', hostname: 'WS-014', unprotected: true, compliant: 38, evaluated: 52, previous: { compliant: 45, evaluated: 52 }, newlyFailed: ['Firewall on'], newlyFailedMore: 2 },
        { testName: 'Baseline hygiene', hostname: 'WS-099', unprotected: true, compliant: 0, evaluated: 0, previous: null, newlyFailed: [], newlyFailedMore: 0 },
      ],
    },
    acceptedRisk: 2, hygieneUnprotected: 2, hygieneWorse: 1, hygieneFirst: 0, detectedOnly: 4,
  };
}

const links = { run: 'https://x.test/run', report: 'https://x.test/report', test: (u: string) => `https://x.test/test/${u}` };

function data(over: Partial<FinishedEmailData> = {}): FinishedEmailData {
  return {
    runTag: 'PA-RUN-7F3A21', timezone: 'America/Santo_Domingo',
    startedAt: new Date('2026-12-08T13:00:00Z'), finishedAt: new Date('2026-12-08T13:47:00Z'),
    counts: { protected: 61, prevented: 9, detected: 4, unprotected: 7, error: 2, notRun: 1 },
    uiUrl: 'https://x.test/app', findings: fixture(), links, ...over,
  };
}

describe('buildFinishedEmail with findings', () => {
  it('subject gains " — 2 newly unprotected" and keeps the old subject when none is new', () => {
    expect(buildFinishedEmail(data()).subject).toBe('[ProjectAchilles] Security testing finished — PA-RUN-7F3A21 — 2 newly unprotected');
    const f = fixture();
    f.newlyUnprotected = { pairs: 0, items: [], more: 0 };
    expect(buildFinishedEmail(data({ findings: f })).subject).toBe('[ProjectAchilles] Security testing finished — PA-RUN-7F3A21');
  });

  it('shows the summary line, the scope "6 tests on 14 hosts" and the six counts', () => {
    const { html } = buildFinishedEmail(data());
    expect(html).toContain('2 results got worse since the previous run.');
    expect(html).toContain('6 tests on 14 hosts');
    for (const label of ['Protected', 'Prevented', 'Detected', 'Unprotected', 'Error', 'Not run']) expect(html).toContain(`>${label}</div>`);
  });

  it('draws Act first with previous state and date, techniques with names, the advice box and a Full guidance link', () => {
    const { html } = buildFinishedEmail(data());
    expect(html).toContain('Act first · newly unprotected (2)');
    expect(html).toContain('Was <strong style="color:#15803d;">Protected</strong> on Dec 7');
    expect(html).toContain('T1486');
    expect(html).toContain('Data Encrypted for Impact');
    expect(html).toContain('Enable controlled folder access for user data folders.');
    expect(html).toContain('href="https://x.test/test/uuid-ransomware-chain"');
    expect(html).toContain('Full guidance');
  });

  it('says "All 6 stages ran, none was stopped." for a multi-stage test and nothing about stages for a single one', () => {
    const { html } = buildFinishedEmail(data());
    expect(html).toContain('All 6 stages ran, none was stopped.');
    expect(html.match(/stages ran/g)).toHaveLength(1);
  });

  it('says no advice could be read when the excerpt is null', () => {
    const { html } = buildFinishedEmail(data());
    expect(html).toContain('No advice could be read for this technique.');
  });

  describe('an earlier result that a person\'s confirmation decided', () => {
    it('is said after the previous state of a newly unprotected test, on every host or on some', () => {
      const f = fixture();
      f.newlyUnprotected.items[0].previousConfirmed = 1;
      expect(buildFinishedEmail(data({ findings: f })).html)
        .toContain('Was <strong style="color:#15803d;">Protected</strong> on Dec 7 (confirmed by a person). All 6 stages ran, none was stopped.');
      f.newlyUnprotected.items[0] = { ...f.newlyUnprotected.items[0], hostCount: 3, previousHostCount: 2, previousConfirmed: 1 };
      expect(buildFinishedEmail(data({ findings: f })).html)
        .toContain('on Dec 7 on 2 of 3 hosts (on 1 of 2 hosts confirmed by a person).');
      // The other card has none, and says nothing.
      expect(buildFinishedEmail(data({ findings: f })).html).toMatch(/Was <strong[^>]*>Detected<\/strong> on Dec 7\.</);
    });

    it('is said under a still unprotected and a fixed row', () => {
      const f = fixture();
      f.stillUnprotected.items[0].previousConfirmed = 4;
      f.stillUnprotected.items[1] = { ...f.stillUnprotected.items[1], since: null, previousConfirmed: 1 };
      f.fixed.items[0].previousConfirmed = 2;
      const { html } = buildFinishedEmail(data({ findings: f }));
      expect(html).toContain('26 days</span><br><span style="color:#71717a;font-size:12px;">previous result confirmed by a person</span>');
      // A row with no date still says it.
      const lab = html.slice(html.indexOf('LAB-02'), html.indexOf('First result (1)'));
      expect(lab).toContain('<td align="right"');
      expect(lab).toMatch(/>previous result confirmed by a person<\/span>/);
      expect(lab).not.toContain('since');
      expect(html).toContain('Microsoft Defender</span><br><span style="color:#71717a;font-size:12px;">previous result on 2 of 3 hosts confirmed by a person</span>');
    });

    it('is not mentioned in an email with none', () => {
      expect(buildFinishedEmail(data()).html).not.toContain('confirmed by a person');
    });
  });

  it('draws Still unprotected with "since Nov 12" and "26 days", and "since at least" when bounded', () => {
    const { html } = buildFinishedEmail(data());
    expect(html).toContain('Still unprotected (5)');
    expect(html).toContain('since Nov 12');
    expect(html).toContain('26 days');
    expect(html).toContain('since at least Dec 5');
    expect(html).toContain('4 hosts: WS-014, WS-022, WS-027, WS-040');
  });

  it('draws First result, Fixed, Accepted risk, Cyber hygiene and No result, and leaves out an empty section', () => {
    const { html } = buildFinishedEmail(data());
    expect(html).toContain('First result (1)');
    expect(html).toContain('Fixed since the previous run (3)');
    expect(html).toContain('now Prevented');
    expect(html).toContain('Microsoft Defender');
    expect(html).toContain('2 unprotected results are covered by a risk acceptance.');
    expect(html).toContain('4 runs were Detected only: an alert was raised but the activity was not stopped.');
    expect(html).toContain('Cyber hygiene (2)');
    expect(html).toContain('38 of 52 controls compliant');
    expect(html).toContain('Firewall on');
    expect(html).toContain('No result (3)');
    expect(html).toContain('offline for the whole window');
    const f = fixture();
    f.fixed = { pairs: 0, items: [], more: 0 };
    f.firstResult = { pairs: 0, items: [], more: 0 };
    const out = buildFinishedEmail(data({ findings: f })).html;
    expect(out).not.toContain('Fixed since the previous run');
    expect(out).not.toContain('First result');
  });

  it('counts calendar days in the notice timezone', () => {
    const f = fixture();
    // Nov 12 16:00 to Dec 8 09:47 in Santo Domingo: 26 calendar days, though under 26 x 24 hours.
    f.stillUnprotected.items[0].since = '2026-11-12T20:00:00Z';
    const { html } = buildFinishedEmail(data({ findings: f }));
    expect(html).toContain('since Nov 12<br>');
    expect(html).toContain('26 days');
    expect(html).not.toContain('25 days');
  });

  it('ends each No result line with one period', () => {
    const f = fixture();
    f.noResult.items[1].reason = 'Did not run.';
    const { html } = buildFinishedEmail(data({ findings: f }));
    expect(html).toContain('2 hosts: WS-009, WS-011: ended with an error.<br>');
    expect(html).toContain('1 host: LAP-07: Did not run.</td>');
    expect(html).not.toContain('..');
  });

  it('never draws "0 of 0" for a hygiene item with no control data', () => {
    const { html } = buildFinishedEmail(data());
    expect(html).not.toContain('0 of 0');
    expect(html).toContain('WS-099');
    expect(html).toContain('Not compliant');
  });

  it('shows "+N more" with the run link when a section was cut', () => {
    const f = fixture();
    f.stillUnprotected.more = 3;
    const { html } = buildFinishedEmail(data({ findings: f }));
    expect(html).toContain('>+3 more</a>');
    expect(html).toContain('href="https://x.test/run"');
    expect(html).toContain('Open this run in ProjectAchilles');
    expect(html).toContain('Full report, last 30 days');
  });

  it('escapes HTML in advice, test names, host names and reasons', () => {
    const f = fixture();
    f.newlyUnprotected.items[0].advice = { techniqueId: null, excerpt: '<script>alert(1)</script><a href="http://x">y</a>' };
    f.newlyUnprotected.items[0].testName = '<b>Evil</b>';
    f.stillUnprotected.items[0].hosts = ['<i>H</i>'];
    f.noResult.items[0].reason = '<u>why</u>';
    const { html } = buildFinishedEmail(data({ findings: f }));
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<b>Evil</b>');
    expect(html).not.toContain('<i>H</i>');
    expect(html).not.toContain('<u>why</u>');
  });

  it('adds "The comparison with earlier results could not be made." when comparisonUnavailable is set, and nothing else', () => {
    const plain = data({ findings: undefined, links: undefined });
    const flagged = buildFinishedEmail({ ...plain, comparisonUnavailable: true });
    const base = buildFinishedEmail(plain);
    expect(flagged.subject).toBe(base.subject);
    expect(flagged.html).toContain('The comparison with earlier results could not be made.');
    expect(flagged.html.replace(/<tr><td[^>]*>The comparison with earlier results could not be made\.<\/td><\/tr>\n?/, '')).toBe(base.html);
  });

  it('formats dates in the notice timezone', () => {
    const f = fixture();
    f.newlyUnprotected.items[0].previousAt = '2026-12-08T02:00:00Z'; // still Dec 7 evening in Santo Domingo
    expect(buildFinishedEmail(data({ findings: f })).html).toContain('on Dec 7');
    expect(buildFinishedEmail(data({ findings: f, timezone: 'UTC' })).html).toContain('on Dec 8');
  });
});
