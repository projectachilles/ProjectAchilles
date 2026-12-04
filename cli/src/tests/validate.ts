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
/** The page has no anchor of its own for the kit warning; this is its section heading's. */
export const KIT_OUTDATED_ANCHOR = 'the-shared-test-kit-and-kit_version';

export function problemUrl(code: string): string {
  return `${DOCS_URL}#${code === 'kit_outdated' ? KIT_OUTDATED_ANCHOR : code}`;
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** A repository root (has tests_source/) or a tests_source folder: an empty one is a fresh library, not a mistake. */
export function isLibraryPath(input: string): boolean {
  const root = path.resolve(input);
  return path.basename(root) === 'tests_source' ? isDir(root) : isDir(path.join(root, 'tests_source'));
}

const rel = (from: string, to: string) => path.relative(from, to).split(path.sep).join('/');

/** `path` may be a repository root (has tests_source/), a tests_source folder, or one test folder. */
export function validateLibrary(input: string): ValidationReport {
  const root = path.resolve(input);
  const base = path.basename(root);
  const minKitVersion = MIN_KIT_VERSION;

  let layout: LayoutFinding[] = [];
  let tests: ValidatedTest[];
  let kitVersion: number | null = null;
  let kitOutdated = false;

  if (UUID_PATTERN.test(base) && isDir(root)) {
    const parent = path.basename(path.dirname(root));
    const category = (KNOWN_CATEGORIES as readonly string[]).includes(parent) ? parent : null;
    tests = [{ uuid: base, category, path: '.', warnings: checkTestFolder(root, base) }];
  } else {
    const nested = path.join(root, 'tests_source');
    const isRepo = isDir(nested);
    const source = isRepo ? nested : root;
    if (isRepo) {
      kitVersion = readKitVersion(root);
      kitOutdated = kitVersion === null || kitVersion < minKitVersion;
    }
    layout = checkSourceLayout(source);
    tests = listTestFolders(source).map(t => ({
      uuid: t.uuid,
      category: t.category,
      path: rel(root, t.dir),
      warnings: checkTestFolder(t.dir, t.uuid),
    }));
  }

  const ok = (tests.length > 0 || isLibraryPath(root)) && layout.length === 0 && !kitOutdated && tests.every(t => t.warnings.length === 0);
  return { root, kitVersion, minKitVersion, kitOutdated, layout, tests, ok };
}
