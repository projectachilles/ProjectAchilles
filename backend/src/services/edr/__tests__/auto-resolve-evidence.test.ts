import { describe, it, expect } from 'vitest';
import { alertNamesTest, EVIDENCE_HOLDS_UUID } from '../auto-resolve-evidence.js';

describe('auto-resolve evidence', () => {
  const ID = 'abcdefab-2222-4333-8444-555555555555';

  it('the search covers a field mapped as text with .keyword, and one mapped as a keyword itself', () => {
    const should = (EVIDENCE_HOLDS_UUID.bool?.should ?? []) as Array<{ regexp: Record<string, { value: string }> }>;
    expect(should.map((c) => Object.keys(c.regexp)[0]).sort()).toEqual([
      'evidence_filenames', 'evidence_filenames.keyword', 'evidence_filepaths', 'evidence_filepaths.keyword',
    ]);
    for (const { regexp } of should) {
      const whole = new RegExp(`^(?:${Object.values(regexp)[0].value})$`);
      expect(whole.test(`c:\\f0\\${ID}-t1059.exe`)).toBe(true);
      expect(whole.test('c:\\program files\\tailscale\\tailscaled.exe')).toBe(false);
    }
    expect(EVIDENCE_HOLDS_UUID.bool?.minimum_should_match).toBe(1);
  });

  it('only a whole UUID can be named, in any case', () => {
    const source = { evidence_filenames: [`${ID}.exe`], evidence_filepaths: ['c:\\f0\\bundle-a.exe'] };
    expect(alertNamesTest(source, ID)).toBe(true);
    expect(alertNamesTest(source, ID.toUpperCase())).toBe(true);
    for (const id of ['', 'a', 'bundle-a', ID.slice(0, 13), `${ID}.exe`, ID.replaceAll('-', '')]) expect(alertNamesTest(source, id)).toBe(false);
  });
});
