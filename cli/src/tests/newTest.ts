/**
 * `achilles tests new`: create a test in an organization's own repository by
 * copying an existing one under a fresh UUID. Offline, no sign-in.
 *
 * These rules are mirrored by the template repository's `scripts/new-test.sh`
 * and must be kept identical to it: category in KNOWN_CATEGORIES, source UUID
 * found in the library, a fresh UUID, regular files and folders only (a symlink
 * is an error), build outputs skipped, case-insensitive UUID replacement in
 * paths and text files, the NAME/heading edits, temp folder then rename.
 * The contract code (categories, folder listing, warnings) is the console's own.
 */

import * as fs from 'fs';
import * as path from 'path';
import crypto from 'crypto';
import { KNOWN_CATEGORIES, UUID_PATTERN } from '../../../backend/src/services/browser/categories.js';
import { listTestFolders } from '../../../backend/src/services/browser/testFolders.js';
import { checkTestFolder } from '../../../backend/src/services/browser/testContract.js';
import type { TestWarningCode } from '../../../backend/src/services/browser/testContract.js';

export class NewTestError extends Error {}

export interface NewTestOptions {
  category: string;
  from: string;
  name?: string;
  /** Repository root (holds tests_source/). Default: the current folder. */
  root?: string;
}

export interface NewTestResult {
  uuid: string;
  dir: string;
  /** Source paths (relative, '/') left out: build outputs and binary files. */
  skipped: string[];
  /** What --name could not change. */
  notes: string[];
  warnings: TestWarningCode[];
}

interface Entry { rel: string; abs: string; dir: boolean }

function isText(file: string): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(8192);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return !buf.subarray(0, n).includes(0);
  } finally {
    fs.closeSync(fd);
  }
}

export function newTest(opts: NewTestOptions): NewTestResult {
  const root = path.resolve(opts.root ?? '.');
  const { category, from } = opts;
  const source = path.join(root, 'tests_source');

  if (!(KNOWN_CATEGORIES as readonly string[]).includes(category)) {
    throw new NewTestError(`Unknown category "${category}". Use one of: ${KNOWN_CATEGORIES.join(', ')}`);
  }
  if (!UUID_PATTERN.test(from)) throw new NewTestError('--from must be the UUID of an existing test');
  if (opts.name !== undefined && (/[\r\n]/.test(opts.name) || opts.name.includes('*/') || opts.name.trim() === '')) {
    throw new NewTestError('--name must be one line of text and cannot contain "*/"');
  }
  const lst = (p: string) => { try { return fs.lstatSync(p); } catch { return null; } };
  const srcStat = lst(source);
  if (!srcStat) throw new NewTestError(`${root} has no tests_source/ folder (use --root <repository>)`);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) throw new NewTestError(`${source} is not a real folder (a symlink or a file); nothing was written`);

  const found = listTestFolders(source).find(t => t.uuid.toLowerCase() === from.toLowerCase());
  if (!found) throw new NewTestError(`No test ${from} found under ${source}`);
  if (found.category === null) {
    throw new NewTestError('This library keeps its tests directly under tests_source/ (no category folders); new would hide them. Move them into category folders first.');
  }

  const uuid = crypto.randomUUID().toLowerCase();
  const categoryDir = path.join(source, category);
  const catStat = lst(categoryDir);
  if (catStat && (catStat.isSymbolicLink() || !catStat.isDirectory())) {
    throw new NewTestError(`${categoryDir} is not a real folder (a symlink or a file); nothing was written`);
  }
  const dest = path.join(categoryDir, uuid);
  if (fs.existsSync(dest)) throw new NewTestError(`${dest} already exists; nothing was written`);

  // Plan: walk the whole source first, so a symlink anywhere writes nothing.
  const entries: Entry[] = [];
  const skipped: string[] = [];
  const fromLower = from.toLowerCase();
  const walk = (dir: string, relDir: string): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const rel = relDir === '' ? name : `${relDir}/${name}`;
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) throw new NewTestError(`The source has a symlink (${rel}); copy refused, nothing was written`);
      if (st.isDirectory()) {
        if (name === 'build') { skipped.push(rel); checkSkipped(abs); continue; }
        entries.push({ rel, abs, dir: true });
        walk(abs, rel);
      } else if (st.isFile()) {
        const lower = name.toLowerCase();
        if (lower === fromLower || lower === `${fromLower}.exe` || !isText(abs)) { skipped.push(rel); continue; }
        entries.push({ rel, abs, dir: false });
      } else {
        throw new NewTestError(`The source has something that is neither a file nor a folder (${rel}); copy refused`);
      }
    }
  };
  // A skipped folder is still checked, by the walk's own rule: a symlink or
  // a special file anywhere in the source refuses the copy.
  const checkSkipped = (dir: string): void => {
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      const rel = path.relative(found.dir, abs).split(path.sep).join('/');
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) throw new NewTestError(`The source has a symlink (${rel}); copy refused, nothing was written`);
      if (st.isDirectory()) checkSkipped(abs);
      else if (!st.isFile()) throw new NewTestError(`The source has something that is neither a file nor a folder (${rel}); copy refused`);
    }
  };
  walk(found.dir, '');

  // `from` is a UUID today; every pattern character is escaped all the same.
  const re = new RegExp(from.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&'), 'gi');
  const swap = (s: string) => s.replace(re, uuid);
  const notes: string[] = [];

  fs.mkdirSync(categoryDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(categoryDir, '.new-test-'));
  try {
    for (const e of entries) {
      const out = path.join(tmp, ...swap(e.rel).split('/'));
      if (e.dir) { fs.mkdirSync(out, { recursive: true }); continue; }
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, swap(fs.readFileSync(e.abs, 'latin1')), 'latin1');
      fs.chmodSync(out, fs.statSync(e.abs).mode & 0o777);
    }

    if (opts.name !== undefined) {
      // Files are handled as latin1 (byte-safe); the name's UTF-8 bytes go through the same way.
      const name = Buffer.from(opts.name.trim(), 'utf8').toString('latin1');
      const goFile = path.join(tmp, `${uuid}.go`);
      let edited = false;
      if (fs.existsSync(goFile)) {
        const src = fs.readFileSync(goFile, 'latin1');
        const header = /\/\*[\s\S]*?\*\//.exec(src);
        if (header && /^[ \t]*NAME:/im.test(header[0])) {
          const next = header[0].replace(/^([ \t]*NAME:[ \t]*)(.*)$/im, (_m, label: string) => `${label}${name}`);
          fs.writeFileSync(goFile, src.slice(0, header.index) + next + src.slice(header.index + header[0].length), 'latin1');
          edited = true;
        }
      }
      if (!edited) notes.push(`--name: no NAME: line in the metadata header of ${uuid}.go; left as is`);
      const readme = path.join(tmp, 'README.md');
      let headed = false;
      if (fs.existsSync(readme)) {
        const src = fs.readFileSync(readme, 'latin1');
        if (/^# .*$/m.test(src)) {
          fs.writeFileSync(readme, src.replace(/^# .*$/m, () => `# ${name}`), 'latin1');
          headed = true;
        }
      }
      if (!headed) notes.push('--name: no "# " heading in README.md; left as is');
    }

    if (fs.existsSync(dest)) throw new NewTestError(`${dest} already exists; nothing was written`);
    fs.chmodSync(tmp, fs.statSync(found.dir).mode & 0o777);
    fs.renameSync(tmp, dest);
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }

  return { uuid, dir: dest, skipped, notes, warnings: checkTestFolder(dest, uuid) };
}
