import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TestIndexer } from '../testIndexer.js';
import { registerRepositoryRoot, clearRepositoryRoots } from '../repositoryRoot.js';

const UUID = '7659eeba-f315-440e-9882-4aa015d68b27';
const OTHER = '11111111-2222-3333-4444-555555555555';
const dirs: string[] = [];

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-findings-'));
  dirs.push(d);
  return d;
}
function write(file: string, content = ''): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
function goodTest(parent: string, uuid = UUID): string {
  const dir = path.join(parent, uuid);
  write(path.join(dir, `${uuid}.go`), `/*\nID: ${uuid}\nNAME: Good test\nTECHNIQUE: T1059\n*/\npackage main\n`);
  write(path.join(dir, 'README.md'), '**Test Score**: **7.5/10**\n\n## Overview\nSomething.\n');
  return dir;
}

afterEach(() => {
  clearRepositoryRoots();
  vi.restoreAllMocks();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('TestIndexer findings and overrides', () => {
  it('records an override when a later source has the uuid', () => {
    const own = tmp();
    const upstream = tmp();
    goodTest(path.join(own, 'intel-driven'));
    goodTest(path.join(upstream, 'cyber-hygiene'));
    const indexer = new TestIndexer([
      { path: own, provenance: 'own' },
      { path: upstream, provenance: 'upstream' },
    ]);
    const tests = indexer.scanAllTests();
    expect(tests.map(t => t.uuid)).toEqual([UUID]);
    expect(tests[0].source).toBe('own');
    expect(indexer.getOverrides()).toEqual([{ uuid: UUID, winner: 'own', hidden: 'upstream' }]);
  });

  it('a uuid in two categories of one source is not an override', () => {
    const own = tmp();
    goodTest(path.join(own, 'intel-driven'));
    goodTest(path.join(own, 'cyber-hygiene'));
    const indexer = new TestIndexer([{ path: own, provenance: 'own' }]);
    indexer.scanAllTests();
    expect(indexer.getOverrides()).toEqual([]);
  });

  it('reports a root uuid folder beside category folders, and does not list it', () => {
    const own = tmp();
    goodTest(path.join(own, 'intel-driven'));
    goodTest(own, OTHER);
    const indexer = new TestIndexer([{ path: own, provenance: 'own' }]);
    const tests = indexer.scanAllTests();
    expect(tests.map(t => t.uuid)).toEqual([UUID]);
    expect(indexer.getFindings().layout).toEqual([
      { code: 'uuid_outside_category', path: OTHER, provenance: 'own' },
    ]);
  });

  it('lists a test with warnings and records them by uuid; clean tests are omitted', () => {
    const own = tmp();
    const bad = goodTest(path.join(own, 'intel-driven'));
    write(path.join(bad, `${UUID}.go`), 'package main\n');
    goodTest(path.join(own, 'intel-driven'), OTHER);
    const indexer = new TestIndexer([{ path: own, provenance: 'own' }]);
    const tests = indexer.scanAllTests();
    expect(tests.map(t => t.uuid).sort()).toEqual([OTHER, UUID].sort());
    const { tests: warnings } = indexer.getFindings();
    expect(warnings.get(UUID)).toContain('no_metadata_header');
    expect(warnings.has(OTHER)).toBe(false);
  });

  it('checks only the winning folder', () => {
    const own = tmp();
    const upstream = tmp();
    goodTest(path.join(own, 'intel-driven'));
    const bad = goodTest(path.join(upstream, 'intel-driven'));
    write(path.join(bad, `${UUID}.go`), 'package main\n');
    const indexer = new TestIndexer([
      { path: own, provenance: 'own' },
      { path: upstream, provenance: 'upstream' },
    ]);
    indexer.scanAllTests();
    expect(indexer.getFindings().tests.has(UUID)).toBe(false);
  });

  it('refresh clears what was fixed, and getters return copies', () => {
    const own = tmp();
    goodTest(path.join(own, 'intel-driven'));
    const stray = goodTest(own, OTHER);
    const indexer = new TestIndexer([{ path: own, provenance: 'own' }]);
    indexer.scanAllTests();
    const first = indexer.getFindings();
    first.layout.length = 0;
    expect(indexer.getFindings().layout).toHaveLength(1);
    fs.rmSync(stray, { recursive: true });
    indexer.refresh();
    expect(indexer.getFindings().layout).toEqual([]);
  });

  it('listed tests are unchanged by the checks', () => {
    const own = tmp();
    const upstream = tmp();
    goodTest(path.join(own, 'intel-driven'));
    goodTest(own, OTHER);
    goodTest(path.join(upstream, 'cyber-hygiene'), OTHER);
    const indexer = new TestIndexer([
      { path: own, provenance: 'own' },
      { path: upstream, provenance: 'upstream' },
    ]);
    const tests = indexer.scanAllTests();
    expect(tests.map(t => `${t.uuid}:${t.source}`).sort()).toEqual([`${OTHER}:upstream`, `${UUID}:own`].sort());
    expect(indexer.getAllTests().map(t => t.uuid).sort()).toEqual([OTHER, UUID].sort());
  });

  it('reports a missing source root (a repository with no tests_source/ folder)', () => {
    const clone = tmp();
    goodTest(path.join(clone, 'intel-driven'));
    const root = path.join(clone, 'tests_source');
    registerRepositoryRoot(root, clone);
    const indexer = new TestIndexer([{ path: root, provenance: 'own' }]);
    expect(indexer.scanAllTests()).toEqual([]);
    expect(indexer.getFindings().layout).toEqual([
      { code: 'source_root_refused', path: '', provenance: 'own' },
    ]);
  });

  it('reports a Git-synced root that is a link, and lists nothing from it', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const base = fs.realpathSync(tmp());
    const clone = path.join(base, 'clone');
    const outside = path.join(base, 'outside');
    goodTest(path.join(outside, 'intel-driven'));
    fs.mkdirSync(clone);
    const root = path.join(clone, 'tests_source');
    fs.symlinkSync(outside, root, 'dir');
    registerRepositoryRoot(root, clone);
    const indexer = new TestIndexer([{ path: root, provenance: 'own' }]);
    expect(indexer.scanAllTests()).toEqual([]);
    expect(indexer.getFindings().layout).toEqual([
      { code: 'source_root_refused', path: '', provenance: 'own' },
    ]);
  });
});
