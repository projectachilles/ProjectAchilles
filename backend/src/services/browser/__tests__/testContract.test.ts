import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { checkSourceLayout, checkTestFolder } from '../testContract.js';
import { readKitVersion, kitMarkers, MIN_KIT_VERSION } from '../kitVersion.js';
import { KNOWN_CATEGORIES } from '../categories.js';

const UUID = '7659eeba-f315-440e-9882-4aa015d68b27';
const dirs: string[] = [];

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-'));
  dirs.push(d);
  return d;
}
function write(file: string, content = ''): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
const GOOD_GO = `/*\nID: ${UUID}\nNAME: Good test\nTECHNIQUE: T1059\n*/\npackage main\n`;
const GOOD_README = '**Test Score**: **7.5/10**\n\n## Overview\nSomething.\n';

function goodTest(root: string, uuid = UUID, extra: Record<string, string> = {}): string {
  const dir = path.join(root, uuid);
  write(path.join(dir, `${uuid}.go`), GOOD_GO.replace(UUID, uuid));
  write(path.join(dir, 'README.md'), GOOD_README);
  for (const [n, c] of Object.entries(extra)) write(path.join(dir, n), c);
  return dir;
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('checkSourceLayout', () => {
  it('f0_library-shaped fixture has no layout findings', () => {
    const root = tmp();
    for (const c of KNOWN_CATEGORIES) goodTest(path.join(root, c), UUID);
    write(path.join(root, 'README.md'), 'x');
    expect(checkSourceLayout(root)).toEqual([]);
  });

  it('flags a UUID folder at the root of a source with a category folder', () => {
    const root = tmp();
    goodTest(path.join(root, 'intel-driven'));
    goodTest(root, '11111111-2222-3333-4444-555555555555');
    expect(checkSourceLayout(root)).toEqual([
      { code: 'uuid_outside_category', path: '11111111-2222-3333-4444-555555555555' },
    ]);
  });

  it('does not flag root UUID folders when there is no category folder', () => {
    const root = tmp();
    goodTest(root);
    expect(checkSourceLayout(root)).toEqual([]);
  });

  it('does not flag a symlinked UUID folder', () => {
    const root = tmp();
    const elsewhere = tmp();
    fs.mkdirSync(path.join(root, 'intel-driven'));
    fs.symlinkSync(elsewhere, path.join(root, '11111111-2222-3333-4444-555555555555'));
    expect(checkSourceLayout(root)).toEqual([]);
  });

  it('flags near category names but not exact ones', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, 'intel-driven'));
    fs.mkdirSync(path.join(root, 'Intel_Driven'));
    fs.mkdirSync(path.join(root, 'mitre top10'));
    expect(checkSourceLayout(root)).toEqual([
      { code: 'near_category_name', path: 'Intel_Driven' },
      { code: 'near_category_name', path: 'mitre top10' },
    ]);
  });

  it('flags a near-UUID name', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, '7659eeba-f315-440e-9882-4aa015d68b2'.padEnd(34, 'a')));
    fs.mkdirSync(path.join(root, 'short-name'));
    const findings = checkSourceLayout(root);
    expect(findings).toHaveLength(1);
    expect(findings[0].code).toBe('near_uuid_name');
  });

  it('reports a missing root as refused', () => {
    expect(checkSourceLayout(path.join(tmp(), 'nope'))).toEqual([{ code: 'source_root_refused', path: '' }]);
  });
});

describe('checkTestFolder', () => {
  it('a complete test has no warnings', () => {
    const dir = goodTest(tmp());
    expect(checkTestFolder(dir, UUID)).toEqual([]);
  });

  // Same rule as KIT_VERSION: a test file is read only as a plain file. A link
  // (which could point at a device that never ends) counts as missing.
  it('a symlinked <uuid>.go is not read: no_main_go', () => {
    const root = tmp();
    write(path.join(root, 'real.go'), GOOD_GO);
    const dir = path.join(root, UUID);
    write(path.join(dir, 'README.md'), GOOD_README);
    fs.symlinkSync(path.join(root, 'real.go'), path.join(dir, `${UUID}.go`));
    expect(checkTestFolder(dir, UUID)).toEqual(['no_main_go']);
  });

  it('no_main_go skips header checks', () => {
    const dir = tmp();
    write(path.join(dir, 'README.md'), GOOD_README);
    expect(checkTestFolder(dir, UUID)).toEqual(['no_main_go']);
  });

  it('no_metadata_header when there is no NAME in a block comment', () => {
    const dir = tmp();
    write(path.join(dir, `${UUID}.go`), 'package main\n// NAME: not in a block\n');
    write(path.join(dir, 'README.md'), GOOD_README);
    expect(checkTestFolder(dir, UUID)).toEqual(['no_metadata_header']);
  });

  it('id_mismatch when the header ID differs from the folder', () => {
    const dir = tmp();
    write(path.join(dir, `${UUID}.go`), `/*\nID: aaaaaaaa-f315-440e-9882-4aa015d68b27\nNAME: X\n*/\n`);
    write(path.join(dir, 'README.md'), GOOD_README);
    expect(checkTestFolder(dir, UUID)).toEqual(['id_mismatch']);
  });

  it('a header without ID is not a mismatch', () => {
    const dir = tmp();
    write(path.join(dir, `${UUID}.go`), `/*\nNAME: X\n*/\n`);
    write(path.join(dir, 'README.md'), GOOD_README);
    expect(checkTestFolder(dir, UUID)).toEqual([]);
  });

  it('no_overview and no_score without a README', () => {
    const dir = tmp();
    write(path.join(dir, `${UUID}.go`), GOOD_GO);
    expect(checkTestFolder(dir, UUID)).toEqual(['no_overview', 'no_score']);
  });

  it('score is accepted from the info card', () => {
    const dir = tmp();
    write(path.join(dir, `${UUID}.go`), GOOD_GO);
    write(path.join(dir, 'README.md'), '## Overview\nText\n');
    write(path.join(dir, `${UUID}_info.md`), '## Test Score: 8.0/10\n');
    expect(checkTestFolder(dir, UUID)).toEqual([]);
  });

  it('kit_marker_below_min only when a marker is below the minimum', () => {
    const dir = goodTest(tmp(), UUID, { 'test_logger.go': '// achilles-kit: 0\npackage main\n' });
    expect(checkTestFolder(dir, UUID)).toEqual(['kit_marker_below_min']);
  });

  it('a marker-less test gets no kit warning', () => {
    const dir = goodTest(tmp(), UUID, { 'test_logger.go': 'package main\n' });
    expect(checkTestFolder(dir, UUID)).toEqual([]);
  });

  it('embeds_left_out when an embedded file is outside the fingerprint', () => {
    const dir = goodTest(tmp(), UUID, {});
    write(path.join(dir, `${UUID}.go`), `${GOOD_GO}\n//go:embed notes.md\nvar notes []byte\n`);
    write(path.join(dir, 'notes.md'), 'x');
    expect(checkTestFolder(dir, UUID)).toEqual(['embeds_left_out']);
  });

  it('returns codes in union order without duplicates', () => {
    const dir = tmp();
    write(path.join(dir, `${UUID}.go`), `/*\nID: bbbbbbbb-f315-440e-9882-4aa015d68b27\nNAME: X\n*/\n//go:embed notes.md\nvar n []byte\n`);
    write(path.join(dir, 'notes.md'), 'x');
    write(path.join(dir, 'test_logger.go'), '// achilles-kit: 0\n');
    write(path.join(dir, 'org_resolver.go'), '// achilles-kit: 0\n');
    expect(checkTestFolder(dir, UUID)).toEqual(['id_mismatch', 'no_overview', 'no_score', 'kit_marker_below_min', 'embeds_left_out']);
  });
});

describe('kitVersion', () => {
  it('reads a positive integer KIT_VERSION', () => {
    const root = tmp();
    write(path.join(root, 'KIT_VERSION'), ' 3\n');
    expect(readKitVersion(root)).toBe(3);
  });

  it('returns null when missing or not an integer', () => {
    const root = tmp();
    expect(readKitVersion(root)).toBeNull();
    write(path.join(root, 'KIT_VERSION'), '1.2');
    expect(readKitVersion(root)).toBeNull();
    write(path.join(root, 'KIT_VERSION'), '0');
    expect(readKitVersion(root)).toBeNull();
  });

  // A repository can carry a KIT_VERSION symlink to a device (/dev/zero) that
  // never ends; the console reads it on a request. These tests use a link to a
  // plain file and an oversized plain file only: a test that pointed at a
  // device would hang or exhaust memory if the guard ever broke.
  it('does not follow a KIT_VERSION symlink, even to a good file', () => {
    const root = tmp();
    write(path.join(root, 'elsewhere'), '3\n');
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'KIT_VERSION'));
    expect(readKitVersion(root)).toBeNull();
  });

  it('does not read a KIT_VERSION longer than one number needs', () => {
    const root = tmp();
    write(path.join(root, 'KIT_VERSION'), `3${' '.repeat(100)}\n`);
    expect(readKitVersion(root)).toBeNull();
  });

  it('a folder named KIT_VERSION is no version', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, 'KIT_VERSION'));
    expect(readKitVersion(root)).toBeNull();
  });

  it('collects markers from test_logger*.go and org_resolver.go at the top level only', () => {
    const dir = tmp();
    write(path.join(dir, 'test_logger.go'), '  //   achilles-kit:   2  \n');
    write(path.join(dir, 'test_logger_windows.go'), '// achilles-kit: 4\n');
    write(path.join(dir, 'org_resolver.go'), '// achilles-kit: 1\n');
    write(path.join(dir, 'other.go'), '// achilles-kit: 9\n');
    write(path.join(dir, 'sub', 'test_logger.go'), '// achilles-kit: 8\n');
    expect(kitMarkers(dir).sort()).toEqual([1, 2, 4]);
    expect(MIN_KIT_VERSION).toBe(1);
  });
});
