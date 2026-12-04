import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { newTest, NewTestError } from '../tests/newTest.js';
import { validateLibrary } from '../tests/validate.js';
import { parseArgs, dispatch } from '../commands/registry.js';
import '../commands/tests.js';

const OLD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_RE = /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/;

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'newtest-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); vi.restoreAllMocks(); process.exitCode = undefined; });

function writeTest(dir: string, uuid = OLD) {
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, `${uuid}.go`), `/*\nID: ${uuid.toUpperCase()}\n  NAME: Old name\n*/\npackage main\n// ${uuid}\n`);
  fs.writeFileSync(path.join(dir, 'README.md'), `# Old title\n\n## Overview\nSee ${uuid}.\n\n**Test Score**: **7/10**\n`);
  fs.writeFileSync(path.join(dir, `${uuid}_info.md`), `info ${uuid}\n`);
  fs.writeFileSync(path.join(dir, 'sub', `${uuid}-notes.txt`), `note ${uuid}\n`);
}

function repo(): string {
  const r = path.join(tmp, 'repo');
  writeTest(path.join(r, 'tests_source', 'mitre-top10', OLD));
  return r;
}
const target = (r: string) => path.join(r, 'tests_source', 'mitre-top10');
const tree = (d: string): string[] => fs.readdirSync(d, { recursive: true }).map(String).sort();

describe('newTest', () => {
  it('copies under a new UUID: names, contents, name, header', () => {
    const r = repo();
    const res = newTest({ category: 'mitre-top10', from: OLD, name: 'Copy', root: r });
    expect(res.uuid).toMatch(UUID_RE);
    expect(res.uuid).not.toBe(OLD);
    expect(res.dir).toBe(path.join(target(r), res.uuid));
    const files = tree(res.dir);
    expect(files).toContain(`${res.uuid}.go`);
    expect(files).toContain(`sub/${res.uuid}-notes.txt`);
    expect(files.join('\n')).not.toMatch(new RegExp(OLD, 'i'));
    for (const f of files.filter(f => fs.statSync(path.join(res.dir, f)).isFile())) {
      expect(fs.readFileSync(path.join(res.dir, f), 'utf8')).not.toMatch(new RegExp(OLD, 'i'));
    }
    const go = fs.readFileSync(path.join(res.dir, `${res.uuid}.go`), 'utf8');
    expect(go).toContain(`ID: ${res.uuid}\n`);
    expect(go).toContain('  NAME: Copy\n');
    expect(fs.readFileSync(path.join(res.dir, 'README.md'), 'utf8')).toMatch(/^# Copy\n/);
    expect(res.warnings).toEqual([]);
    expect(validateLibrary(res.dir).tests[0].warnings).toEqual([]);
    // source untouched
    expect(fs.existsSync(path.join(target(r), OLD, `${OLD}.go`))).toBe(true);
  });

  it('says so when --name has nowhere to go', () => {
    const r = repo();
    const src = path.join(target(r), OLD);
    fs.writeFileSync(path.join(src, 'README.md'), 'no heading\n');
    fs.writeFileSync(path.join(src, `${OLD}.go`), 'package main\n');
    const res = newTest({ category: 'mitre-top10', from: OLD, name: 'X', root: r });
    expect(res.notes.join('\n')).toMatch(/NAME:/);
    expect(res.notes.join('\n')).toMatch(/heading/);
  });

  it.each([
    [{ category: '../x', from: OLD }],
    [{ category: 'mitre-top10', from: `../${OLD}` }],
    [{ category: 'nope', from: OLD }],
    [{ category: 'mitre-top10', from: '' }],
    [{ category: 'mitre-top10', from: OTHER }],
  ])('refuses %j and writes nothing', (o) => {
    const r = repo();
    const before = tree(path.join(r, 'tests_source'));
    expect(() => newTest({ ...o, root: r })).toThrow(NewTestError);
    expect(tree(path.join(r, 'tests_source'))).toEqual(before);
  });

  it('refuses a root without tests_source', () => {
    expect(() => newTest({ category: 'mitre-top10', from: OLD, root: tmp })).toThrow(/tests_source/);
  });

  it('a symlink in the source is an error and nothing is written', () => {
    const r = repo();
    fs.symlinkSync('/etc/hostname', path.join(target(r), OLD, 'link'));
    expect(() => newTest({ category: 'mitre-top10', from: OLD, root: r })).toThrow(/symlink/i);
    expect(fs.readdirSync(target(r))).toEqual([OLD]);
  });

  it.skipIf(process.platform === 'win32')('a special file anywhere, a skipped build/ folder included, is refused and nothing is written', () => {
    for (const where of [[], ['build'], ['build', 'deep']]) {
      fs.rmSync(path.join(tmp, 'repo'), { recursive: true, force: true });
      const r = repo();
      const dir = path.join(target(r), OLD, ...where);
      fs.mkdirSync(dir, { recursive: true });
      execFileSync('mkfifo', [path.join(dir, 'pipe')]);
      expect(() => newTest({ category: 'mitre-top10', from: OLD, root: r })).toThrow(/neither a file nor a folder/);
      expect(fs.readdirSync(target(r))).toEqual([OLD]);
    }
  });

  it('skips and lists binaries, build/ and build outputs', () => {
    const r = repo();
    const src = path.join(target(r), OLD);
    fs.writeFileSync(path.join(src, 'blob.bin'), Buffer.from([1, 0, 2]));
    fs.writeFileSync(path.join(src, `${OLD}.exe`), 'text but an exe');
    fs.writeFileSync(path.join(src, OLD), 'out');
    fs.mkdirSync(path.join(src, 'build'));
    fs.writeFileSync(path.join(src, 'build', 'x.txt'), 'x');
    const res = newTest({ category: 'mitre-top10', from: OLD, root: r });
    expect(res.skipped.sort()).toEqual(['blob.bin', 'build', `${OLD}`, `${OLD}.exe`].sort());
    const files = tree(res.dir);
    expect(files).not.toContain('blob.bin');
    expect(files).not.toContain('build');
    expect(files).not.toContain(res.uuid);
    expect(files).not.toContain(`${res.uuid}.exe`);
  });

  it('a UUID collision fails, leaving the source and the other folder alone', () => {
    const r = repo();
    writeTest(path.join(target(r), OTHER), OTHER);
    const spy = vi.spyOn(crypto, 'randomUUID').mockReturnValue(OTHER as `${string}-${string}-${string}-${string}-${string}`);
    const before = tree(target(r));
    expect(() => newTest({ category: 'mitre-top10', from: OLD, root: r })).toThrow(/exist/);
    expect(spy).toHaveBeenCalled();
    expect(tree(target(r))).toEqual(before);
  });

  it('a collision with the source itself fails', () => {
    const r = repo();
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(OLD as `${string}-${string}-${string}-${string}-${string}`);
    expect(() => newTest({ category: 'mitre-top10', from: OLD, root: r })).toThrow(/exist/);
  });

  it('a symlinked destination category is refused, link target untouched', () => {
    const r = repo();
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(r, 'tests_source', 'intel-driven'));
    expect(() => newTest({ category: 'intel-driven', from: OLD, root: r })).toThrow(/not a real folder|symlink/i);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it('a symlinked tests_source is refused', () => {
    const r = repo();
    const real = path.join(tmp, 'real_src');
    fs.renameSync(path.join(r, 'tests_source'), real);
    fs.symlinkSync(real, path.join(r, 'tests_source'));
    const before = tree(real);
    expect(() => newTest({ category: 'mitre-top10', from: OLD, root: r })).toThrow(/not a real folder|symlink/i);
    expect(tree(real)).toEqual(before);
  });

  it('the new folder has the source folder mode', () => {
    const r = repo();
    fs.chmodSync(path.join(target(r), OLD), 0o755);
    const res = newTest({ category: 'mitre-top10', from: OLD, root: r });
    expect(fs.statSync(res.dir).mode & 0o777).toBe(0o755);
  });

  it('keeps the bytes of a non-UTF-8 text file', () => {
    const r = repo();
    fs.writeFileSync(path.join(target(r), OLD, 'latin.txt'), Buffer.concat([Buffer.from('caf'), Buffer.from([0xe9]), Buffer.from(` ${OLD}\n`)]));
    const res = newTest({ category: 'mitre-top10', from: OLD, root: r });
    const out = fs.readFileSync(path.join(res.dir, 'latin.txt'));
    expect(out[3]).toBe(0xe9);
    expect(out.toString('latin1')).toBe(`caf\xe9 ${res.uuid}\n`);
  });

  it('writes a new category folder when the category has none yet', () => {
    const r = repo();
    const res = newTest({ category: 'intel-driven', from: OLD, root: r });
    expect(res.dir).toContain(path.join('tests_source', 'intel-driven'));
  });
});

describe('achilles tests new', () => {
  async function run(args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
    await dispatch(parseArgs(args));
    // eslint-disable-next-line no-control-regex
    const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
    return { out: plain(out.join('\n')), err: plain(err.join('\n')), code: process.exitCode ?? 0 };
  }

  it('creates the test and prints the folder', async () => {
    const r = repo();
    const res = await run(['tests', 'new', 'mitre-top10', '--from', OLD, '--name', 'Copy', '--root', r]);
    expect(res.code).toBe(0);
    expect(res.out).toMatch(/tests_source\/mitre-top10\/[a-f0-9-]{36}/);
    expect(fs.readdirSync(target(r)).length).toBe(2);
  });

  it('a missing --from exits 2', async () => {
    const res = await run(['tests', 'new', 'mitre-top10', '--root', repo()]);
    expect(res.code).toBe(2);
    expect(res.err).toMatch(/--from/);
  });

  it('a refusal exits 2', async () => {
    const res = await run(['tests', 'new', 'nope', '--from', OLD, '--root', repo()]);
    expect(res.code).toBe(2);
    expect(res.err).toMatch(/category/i);
  });
});
