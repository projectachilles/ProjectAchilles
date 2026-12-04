// The one definition of "a test folder", shared by the console's indexer and
// the offline library check. Imports only Node built-ins and pure modules.

import * as fs from 'fs';
import * as path from 'path';
import { KNOWN_CATEGORIES, UUID_PATTERN } from './categories.js';
import type { KnownCategory } from './categories.js';
import { isUsableSourceRoot } from './repositoryRoot.js';

export interface TestFolder {
  uuid: string;
  dir: string;
  category: KnownCategory | null;
}

/** A path counts only when its final entry is not a symlink. */
function isRealDirectory(candidate: string): boolean {
  try {
    const stats = fs.lstatSync(candidate);
    return !stats.isSymbolicLink() && stats.isDirectory();
  } catch {
    return false;
  }
}

function uuidDirectories(parent: string): Array<{ uuid: string; dir: string }> {
  let entries: string[];
  try {
    entries = fs.readdirSync(parent);
  } catch {
    return [];
  }
  const out: Array<{ uuid: string; dir: string }> = [];
  for (const entry of entries) {
    if (!UUID_PATTERN.test(entry)) continue;
    const dir = path.join(parent, entry);
    if (isRealDirectory(dir)) out.push({ uuid: entry, dir });
  }
  return out;
}

/**
 * The test folders of a source root. Categorical when any known category is a
 * real directory (UUID-named real directories inside each known category, in
 * KNOWN_CATEGORIES order), flat otherwise (at the root). A missing or refused
 * root lists nothing.
 */
export function listTestFolders(root: string): TestFolder[] {
  if (!fs.existsSync(root)) return [];
  if (!isUsableSourceRoot(root)) return [];

  const categorical = KNOWN_CATEGORIES.some(category => {
    const categoryPath = path.join(root, category);
    return fs.existsSync(categoryPath) && isRealDirectory(categoryPath);
  });
  if (!categorical) {
    return uuidDirectories(root).map(f => ({ ...f, category: null }));
  }
  const out: TestFolder[] = [];
  for (const category of KNOWN_CATEGORIES) {
    const categoryPath = path.join(root, category);
    if (!isRealDirectory(categoryPath)) continue;
    for (const f of uuidDirectories(categoryPath)) out.push({ ...f, category });
  }
  return out;
}
