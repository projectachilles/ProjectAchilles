import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { validateLibrary, problemUrl, isLibraryPath } from '../tests/validate.js';
import { makeLibraryFixture } from '../../../backend/src/services/browser/__tests__/fixtures/libraryFixture.js';
import { listTestFolders } from '../../../backend/src/services/browser/testFolders.js';
import { parseArgs, dispatch } from '../commands/registry.js';
import '../commands/tests.js';

const UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const URL_BASE = 'https://docs.projectachilles.io/docs/user-guide/test-browser/library-problems#';

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); vi.restoreAllMocks(); process.exitCode = undefined; });

function writeTest(dir: string, uuid = UUID, extra: Record<string, string> = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const files: Record<string, string> = {
    [`${uuid}.go`]: `/*\nID: ${uuid}\nNAME: A test\n*/\npackage main\n`,
    'README.md': '## Overview\nWhat it does.\n\n**Test Score**: **7/10**\n',
    ...extra,
  };
  for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), c);
}

function cleanRepo(): string {
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'KIT_VERSION'), '1\n');
  writeTest(path.join(repo, 'tests_source', 'intel-driven', UUID));
  return repo;
}

async function run(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  vi.stubEnv('HOME', home);
  vi.stubGlobal('fetch', () => { throw new Error('network used'); });
  await dispatch(parseArgs(args));
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  // eslint-disable-next-line no-control-regex
  const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
  return { out: plain(out.join('\n')), err: plain(err.join('\n')), code: process.exitCode ?? 0, home };
}

describe('validateLibrary', () => {
  it('a clean repository is ok', () => {
    const r = validateLibrary(cleanRepo());
    expect(r).toMatchObject({ ok: true, kitVersion: 1, minKitVersion: 1, kitOutdated: false, layout: [] });
    expect(r.tests).toEqual([{ uuid: UUID, category: 'intel-driven', path: `tests_source/intel-driven/${UUID}`, warnings: [] }]);
  });

  it('missing KIT_VERSION is kitOutdated, not ok', () => {
    const repo = cleanRepo();
    fs.rmSync(path.join(repo, 'KIT_VERSION'));
    expect(validateLibrary(repo)).toMatchObject({ kitVersion: null, kitOutdated: true, ok: false });
  });

  it('a tests_source folder and a single test folder need no kit file', () => {
    const repo = cleanRepo();
    fs.rmSync(path.join(repo, 'KIT_VERSION'));
    const src = validateLibrary(path.join(repo, 'tests_source'));
    expect(src).toMatchObject({ ok: true, kitOutdated: false });
    const one = validateLibrary(path.join(repo, 'tests_source', 'intel-driven', UUID));
    expect(one).toMatchObject({ ok: true, layout: [] });
    expect(one.tests.map(t => [t.uuid, t.category])).toEqual([[UUID, 'intel-driven']]);
  });

  it('reports every layout finding code', () => {
    const repo = cleanRepo();
    const src = path.join(repo, 'tests_source');
    fs.mkdirSync(path.join(src, 'Mitre_Top10'));
    fs.mkdirSync(path.join(src, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'));
    fs.mkdirSync(path.join(src, 'cccccccc-cccc-4ccc-8ccc-ccccccccccc'));
    expect(validateLibrary(repo).layout.map(f => f.code).sort())
      .toEqual(['near_category_name', 'near_uuid_name', 'uuid_outside_category']);
    const file = path.join(tmp, 'afile');
    fs.writeFileSync(file, 'x');
    expect(validateLibrary(file).layout).toEqual([{ code: 'source_root_refused', path: '' }]);
  });

  it('reports every test warning code', () => {
    const dir = path.join(tmp, 'ts', 'intel-driven');
    const u = (c: string) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;
    fs.mkdirSync(path.join(dir, u('1')), { recursive: true }); // nothing at all
    writeTest(path.join(dir, u('2')), u('2'), { [`${u('2')}.go`]: '/* ID: x */ package main' });
    writeTest(path.join(dir, u('3')), u('3'), { [`${u('3')}.go`]: `/*\nID: ${u('4')}\nNAME: n\n*/\n` });
    writeTest(path.join(dir, u('5')), u('5'), { 'test_logger.go': '// achilles-kit: 0\n' });
    writeTest(path.join(dir, u('6')), u('6'), {
      [`${u('6')}.go`]: `/*\nID: ${u('6')}\nNAME: n\n*/\npackage main\n//go:embed notes.md\nvar n string\n`,
      'notes.md': 'x',
    });
    const all = validateLibrary(path.join(tmp, 'ts')).tests.flatMap(t => t.warnings);
    expect(new Set(all)).toEqual(new Set([
      'no_main_go', 'no_metadata_header', 'id_mismatch', 'no_overview', 'no_score',
      'kit_marker_below_min', 'embeds_left_out',
    ]));
  });

  it('parity with the console: tests[].uuid equals the fixture list and listTestFolders', () => {
    const root = path.join(tmp, 'tests_source');
    const { listed } = makeLibraryFixture(root);
    const r = validateLibrary(root);
    expect(r.tests.map(t => t.uuid)).toEqual(listed);
    expect(r.tests.map(t => t.uuid)).toEqual(listTestFolders(root).map(t => t.uuid));
  });
});

describe('validateLibrary: wrong targets', () => {
  it('a FILE named like a test UUID is not a test folder', () => {
    const f = path.join(tmp, UUID);
    fs.writeFileSync(f, 'x');
    const r = validateLibrary(f);
    expect(r.layout).toEqual([{ code: 'source_root_refused', path: '' }]);
    expect(r.tests).toEqual([]);
    expect(r.ok).toBe(false);
  });

  it('a folder with no tests is not ok', () => {
    const empty = path.join(tmp, 'empty');
    fs.mkdirSync(empty);
    const r = validateLibrary(empty);
    expect(r.tests).toEqual([]);
    expect(r.ok).toBe(false);
  });
});

describe('validateLibrary: repositories the console refuses', () => {
  const REFUSED = [{ code: 'source_root_refused', path: 'tests_source' }];

  it('a tests_source that is a symbolic link is refused, and no test is listed', () => {
    const repo = cleanRepo();
    const real = path.join(tmp, 'elsewhere');
    fs.renameSync(path.join(repo, 'tests_source'), real);
    fs.symlinkSync(real, path.join(repo, 'tests_source'), 'dir');
    const r = validateLibrary(repo);
    expect(r.layout).toEqual(REFUSED);
    expect(r.tests).toEqual([]);
    expect(r.ok).toBe(false);
    expect(isLibraryPath(repo)).toBe(false);
    // Given directly: still the repository's folder, still refused.
    const direct = validateLibrary(path.join(repo, 'tests_source'));
    expect(direct.layout).toEqual([{ code: 'source_root_refused', path: '' }]);
    expect(direct.tests).toEqual([]);
    expect(direct.ok).toBe(false);
    expect(isLibraryPath(path.join(repo, 'tests_source'))).toBe(false);
  });

  it('a tests_source that is a file is refused', () => {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, 'KIT_VERSION'), '1\n');
    fs.writeFileSync(path.join(repo, 'tests_source'), 'x');
    const r = validateLibrary(repo);
    expect(r.layout).toEqual(REFUSED);
    expect(r.ok).toBe(false);
  });

  it('a Git repository with category folders at the top and no tests_source is refused, kit still checked', () => {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    writeTest(path.join(repo, 'intel-driven', UUID));
    const r = validateLibrary(repo);
    expect(r.layout).toEqual(REFUSED);
    expect(r.tests).toEqual([]);
    expect(r).toMatchObject({ kitVersion: null, kitOutdated: true, ok: false });
  });

  it('KIT_VERSION alone marks a repository root too', () => {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, 'KIT_VERSION'), '1\n');
    writeTest(path.join(repo, 'intel-driven', UUID));
    const r = validateLibrary(repo);
    expect(r).toMatchObject({ layout: REFUSED, tests: [], kitVersion: 1, kitOutdated: false, ok: false });
  });

  it('a plain folder of tests (no .git, no KIT_VERSION) with category folders still passes', () => {
    const folder = path.join(tmp, 'custom');
    writeTest(path.join(folder, 'intel-driven', UUID));
    const r = validateLibrary(folder);
    expect(r).toMatchObject({ ok: true, layout: [], kitOutdated: false });
    expect(r.tests.map(t => t.uuid)).toEqual([UUID]);
  });

  it('a linked tests_source outside any repository is an operator folder and passes', () => {
    const real = path.join(tmp, 'real');
    writeTest(path.join(real, 'intel-driven', UUID));
    const linked = path.join(tmp, 'mount', 'tests_source');
    fs.mkdirSync(path.dirname(linked));
    fs.symlinkSync(real, linked, 'dir');
    const r = validateLibrary(linked);
    expect(r).toMatchObject({ ok: true, layout: [] });
    expect(r.tests.map(t => t.uuid)).toEqual([UUID]);
  });
});

describe('validateLibrary: --folder (a local folder source, CUSTOM_TESTS_PATH)', () => {
  function gitFolder(): string {
    const folder = path.join(tmp, 'custom');
    fs.mkdirSync(path.join(folder, '.git'), { recursive: true });
    writeTest(path.join(folder, 'intel-driven', UUID));
    return folder;
  }

  it('a Git checkout with categories at its top passes as a folder, with no kit check', () => {
    const r = validateLibrary(gitFolder(), { folder: true });
    expect(r).toMatchObject({ ok: true, layout: [], kitVersion: null, kitOutdated: false });
    expect(r.tests.map(t => [t.uuid, t.category, t.path])).toEqual([[UUID, 'intel-driven', `intel-driven/${UUID}`]]);
  });

  it('a flat folder passes too', () => {
    const folder = path.join(tmp, 'flat');
    writeTest(path.join(folder, UUID));
    fs.writeFileSync(path.join(folder, 'KIT_VERSION'), '0\n');
    expect(validateLibrary(folder, { folder: true })).toMatchObject({ ok: true, kitOutdated: false, tests: [{ uuid: UUID, category: null }] });
  });

  it('an empty folder passes only with a category folder at its top', () => {
    const folder = path.join(tmp, 'fresh');
    fs.mkdirSync(folder);
    expect(validateLibrary(folder, { folder: true }).ok).toBe(false);
    fs.mkdirSync(path.join(folder, 'mitre-top10'));
    expect(validateLibrary(folder, { folder: true })).toMatchObject({ ok: true, tests: [] });
  });

  it('never reads tests_source/: the console reads the folder itself', () => {
    const r = validateLibrary(cleanRepo(), { folder: true });
    expect(r.tests).toEqual([]);
    expect(r.ok).toBe(false);
  });
});

describe('validateLibrary: empty libraries', () => {
  it('a laid-out repository with no tests yet is ok', () => {
    const repo = path.join(tmp, 'fresh');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, 'KIT_VERSION'), '1\n');
    for (const c of ['cyber-hygiene', 'intel-driven', 'mitre-top10', 'phase-aligned']) {
      fs.mkdirSync(path.join(repo, 'tests_source', c), { recursive: true });
      fs.writeFileSync(path.join(repo, 'tests_source', c, '.gitkeep'), '');
    }
    expect(validateLibrary(repo)).toMatchObject({ ok: true, tests: [] });
    expect(validateLibrary(path.join(repo, 'tests_source')).ok).toBe(true);
  });
});

describe('problemUrl', () => {
  it('uses the problem code as the anchor', () => {
    expect(problemUrl('no_score')).toBe(`${URL_BASE}no_score`);
    expect(problemUrl('kit_outdated')).toBe(`${URL_BASE}kit_outdated`);
  });
});

describe('achilles tests validate', () => {
  it('a clean repository: exit 0, offline, no sign-in', async () => {
    const r = await run(['tests', 'validate', cleanRepo()]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('1 test checked, 0 findings');
    expect(fs.readdirSync(r.home)).toEqual([]);
  });

  it('findings: exit 1, one line each with code, path and URL', async () => {
    const repo = cleanRepo();
    fs.rmSync(path.join(repo, 'KIT_VERSION'));
    fs.rmSync(path.join(repo, 'tests_source', 'intel-driven', UUID, 'README.md'));
    const r = await run(['tests', 'validate', repo]);
    expect(r.code).toBe(1);
    expect(r.out).toContain('kit_outdated');
    expect(r.out).toContain(`no_score  tests_source/intel-driven/${UUID}`);
    expect(r.out).toContain(`${URL_BASE}no_overview`);
    expect(r.err).toContain('3 findings');
  });

  it('0 tests found: exit 1 with a hint naming what was looked for', async () => {
    const empty = path.join(tmp, 'empty');
    fs.mkdirSync(empty);
    const r = await run(['tests', 'validate', empty]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('0 tests');
    expect(r.out + r.err).toMatch(/tests_source/);
    expect(r.out + r.err).toMatch(/UUID/);
  });

  it('a Git repository with its categories at the top: exit 1, source_root_refused', async () => {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'KIT_VERSION'), '1\n');
    writeTest(path.join(repo, 'intel-driven', UUID));
    const r = await run(['tests', 'validate', repo]);
    expect(r.code).toBe(1);
    expect(r.out).toContain('source_root_refused  tests_source');
    expect(r.err).toContain('0 tests checked, 1 finding');
  });

  it('a refused repository root suggests --folder', async () => {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    writeTest(path.join(repo, 'intel-driven', UUID));
    const r = await run(['tests', 'validate', repo]);
    expect(r.code).toBe(1);
    expect(r.out).toContain('If this folder is your CUSTOM_TESTS_PATH, use --folder');
  });

  it('--folder after or before the path checks it as a folder source: exit 0', async () => {
    for (const args of [['REPO', '--folder'], ['--folder', 'REPO']]) {
      const repo = path.join(tmp, `repo-${args[0]}`);
      fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
      writeTest(path.join(repo, 'intel-driven', UUID));
      const r = await run(['tests', 'validate', ...args.map(a => (a === 'REPO' ? repo : a))]);
      expect(r.code, args.join(' ')).toBe(0);
      expect(r.out).toContain('1 test checked, 0 findings');
    }
  });

  it('an empty library exits 0 and says 0 tests', async () => {
    const repo = path.join(tmp, 'fresh');
    fs.mkdirSync(path.join(repo, 'tests_source', 'mitre-top10'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'KIT_VERSION'), '1\n');
    const r = await run(['tests', 'validate', repo]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('0 tests');
  });

  it('--json prints the report', async () => {
    const r = await run(['tests', 'validate', cleanRepo(), '--json']);
    const j = JSON.parse(r.out);
    expect(Object.keys(j).sort()).toEqual(['kitOutdated', 'kitVersion', 'layout', 'minKitVersion', 'ok', 'root', 'tests']);
    expect(j.ok).toBe(true);
  });

  it('a path that does not exist exits 2', async () => {
    const r = await run(['tests', 'validate', path.join(tmp, 'nope')]);
    expect(r.code).toBe(2);
    expect(r.err).toContain('does not exist');
  });

  it('defaults to the current folder', async () => {
    const repo = cleanRepo();
    const cwd = process.cwd();
    process.chdir(repo);
    try {
      expect((await run(['tests', 'validate'])).code).toBe(0);
    } finally {
      process.chdir(cwd);
    }
  });

  it('`tests` alone prints help', async () => {
    const r = await run(['tests']);
    expect(r.out).toContain('validate');
    expect(r.code).toBe(0);
  });
});
