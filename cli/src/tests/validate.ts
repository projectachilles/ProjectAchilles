/**
 * Offline check of a test library, using the console's own contract code
 * (imported from the backend by path: the same functions the indexer runs),
 * so the CLI and the console cannot disagree. No config, sign-in or network.
 */

import * as fs from 'fs';
import * as path from 'path';
import { checkSourceLayout, checkTestFolder } from '../../../backend/src/services/browser/testContract.js';
import type { LayoutFinding, TestWarningCode } from '../../../backend/src/services/browser/testContract.js';
import { listTestFolders } from '../../../backend/src/services/browser/testFolders.js';
import { readKitVersion, MIN_KIT_VERSION } from '../../../backend/src/services/browser/kitVersion.js';
import { KNOWN_CATEGORIES, UUID_PATTERN } from '../../../backend/src/services/browser/categories.js';

export type { LayoutFinding, TestWarningCode };

export interface ValidatedTest {
  uuid: string;
  category: string | null;
  /** Relative to the checked path, '/' separated. */
  path: string;
  warnings: TestWarningCode[];
}

export interface ValidationReport {
  root: string;
  kitVersion: number | null;
  minKitVersion: number;
  kitOutdated: boolean;
  layout: LayoutFinding[];
  tests: ValidatedTest[];
  ok: boolean;
}

export const DOCS_URL = 'https://docs.projectachilles.io/docs/user-guide/test-browser/library-problems';

/** Every code, `kit_outdated` included, has an anchor of its own name on the page. */
export function problemUrl(code: string): string {
  return `${DOCS_URL}#${code}`;
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** A folder, and not a link to one. */
function isRealDir(p: string): boolean {
  try {
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function exists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * A repository root: it holds `tests_source` (in any form), `.git` or `KIT_VERSION`.
 * The console reads a repository's tests from a real `tests_source/` folder only
 * (`registerRepositoryRoot`), never from category folders at the top.
 */
function isRepositoryRoot(root: string): boolean {
  return ['tests_source', '.git', 'KIT_VERSION'].some(n => exists(path.join(root, n)));
}

/**
 * A folder given as `tests_source`: repository content when its parent is a
 * repository (.git or KIT_VERSION), so usable only as a real folder; otherwise
 * an operator's folder, which may be a link (as TESTS_SOURCE_PATH may be).
 */
function usableTestsSource(dir: string): boolean {
  const parent = path.dirname(dir);
  const inRepository = exists(path.join(parent, '.git')) || exists(path.join(parent, 'KIT_VERSION'));
  return inRepository ? isRealDir(dir) : isDir(dir);
}

/** A repository root with a usable tests_source/, or a usable tests_source folder: an empty one is a fresh library, not a mistake. */
export function isLibraryPath(input: string): boolean {
  const root = path.resolve(input);
  return path.basename(root) === 'tests_source' ? usableTestsSource(root) : isRealDir(path.join(root, 'tests_source'));
}

const rel = (from: string, to: string) => path.relative(from, to).split(path.sep).join('/');

function listed(root: string, source: string): ValidatedTest[] {
  return listTestFolders(source).map(t => ({
    uuid: t.uuid,
    category: t.category,
    path: rel(root, t.dir),
    warnings: checkTestFolder(t.dir, t.uuid),
  }));
}

export interface ValidateOptions {
  /**
   * Check the path as the console's local folder source (CUSTOM_TESTS_PATH):
   * categories or tests at its top, never a repository root (no tests_source/,
   * no kit check: the console exempts the folder source from it).
   */
  folder?: boolean;
}

/** `path` may be a repository root (has tests_source/), a tests_source folder, another folder of tests, or one test folder. */
export function validateLibrary(input: string, options: ValidateOptions = {}): ValidationReport {
  const root = path.resolve(input);
  const base = path.basename(root);
  const minKitVersion = MIN_KIT_VERSION;

  let layout: LayoutFinding[] = [];
  let tests: ValidatedTest[];
  let kitVersion: number | null = null;
  let kitOutdated = false;

  if (options.folder) {
    layout = checkSourceLayout(root);
    tests = listed(root, root);
  } else if (UUID_PATTERN.test(base) && isDir(root)) {
    const parent = path.basename(path.dirname(root));
    const category = (KNOWN_CATEGORIES as readonly string[]).includes(parent) ? parent : null;
    tests = [{ uuid: base, category, path: '.', warnings: checkTestFolder(root, base) }];
  } else if (base === 'tests_source' && !usableTestsSource(root)) {
    layout = [{ code: 'source_root_refused', path: '' }];
    tests = [];
  } else if (base !== 'tests_source' && isRepositoryRoot(root)) {
    kitVersion = readKitVersion(root);
    kitOutdated = kitVersion === null || kitVersion < minKitVersion;
    const source = path.join(root, 'tests_source');
    if (isRealDir(source)) {
      layout = checkSourceLayout(source);
      tests = listed(root, source);
    } else {
      // Missing, a link or a file: the console lists no test from this repository.
      layout = [{ code: 'source_root_refused', path: 'tests_source' }];
      tests = [];
    }
  } else {
    layout = checkSourceLayout(root);
    tests = listed(root, root);
  }

  // An empty library passes only when it is laid out: a repository or tests_source
  // folder, or (with --folder) a folder with a category folder at its top.
  const laidOut = options.folder
    ? KNOWN_CATEGORIES.some(c => isRealDir(path.join(root, c)))
    : isLibraryPath(root);
  const ok = (tests.length > 0 || laidOut) && layout.length === 0 && !kitOutdated && tests.every(t => t.warnings.length === 0);
  return { root, kitVersion, minKitVersion, kitOutdated, layout, tests, ok };
}
