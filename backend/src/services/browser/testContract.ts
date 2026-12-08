// Pure checks of a test library's shape, so authors can fix what the indexer
// silently skips or reads loosely. Nothing here changes which folders count as tests.

import * as fs from 'fs';
import * as path from 'path';
import { KNOWN_CATEGORIES, UUID_PATTERN } from './categories.js';
import { MIN_KIT_VERSION, TEST_FILE_MAX_BYTES, kitMarkers } from './kitVersion.js';
import { readRegularFile } from './boundedRead.js';
import { README_OVERVIEW, README_SCORE, INFO_CARD_SCORE } from './readmeRules.js';
import { embeddedFilesLeftOut } from '../tests/embeddedFiles.js';
import { isUsableSourceRoot } from './repositoryRoot.js';

export type LayoutFindingCode =
  | 'uuid_outside_category'
  | 'near_category_name'
  | 'near_uuid_name'
  | 'source_root_refused';

export interface LayoutFinding {
  code: LayoutFindingCode;
  /** Relative to the source root, '/' separated. */
  path: string;
}

const categories: readonly string[] = KNOWN_CATEGORIES;

function isRealDirectory(p: string): boolean {
  try {
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

export function checkSourceLayout(root: string): LayoutFinding[] {
  if (!isUsableSourceRoot(root) || !fs.existsSync(root)) {
    return [{ code: 'source_root_refused', path: '' }];
  }
  let names: string[];
  try {
    names = fs.readdirSync(root).sort();
  } catch {
    return [{ code: 'source_root_refused', path: '' }];
  }
  const hasCategory = names.some(n => categories.includes(n) && isRealDirectory(path.join(root, n)));
  const findings: LayoutFinding[] = [];
  for (const name of names) {
    if (!isRealDirectory(path.join(root, name))) continue;
    if (UUID_PATTERN.test(name)) {
      if (hasCategory) findings.push({ code: 'uuid_outside_category', path: name });
    } else if (!categories.includes(name) && categories.includes(name.toLowerCase().replace(/[_ ]/g, '-'))) {
      findings.push({ code: 'near_category_name', path: name });
    } else if (name.length >= 32 && name.length <= 40 && /^[a-f0-9-]+$/i.test(name)) {
      findings.push({ code: 'near_uuid_name', path: name });
    }
  }
  return findings;
}

export type TestWarningCode =
  | 'no_main_go'
  | 'no_metadata_header'
  | 'id_mismatch'
  | 'no_overview'
  | 'no_score'
  | 'kit_marker_below_min'
  | 'embeds_left_out';

// Repository content: a regular file only, never through a link, bounded.
function readText(file: string): string | null {
  return readRegularFile(file, TEST_FILE_MAX_BYTES);
}

export function checkTestFolder(testDir: string, uuid: string): TestWarningCode[] {
  const out: TestWarningCode[] = [];

  const source = readText(path.join(testDir, `${uuid}.go`));
  if (source === null) {
    out.push('no_main_go');
  } else {
    const header = source.match(/\/\*\s*([\s\S]*?)\*\//)?.[1];
    if (header === undefined || !/NAME:\s*(.+)/i.test(header)) {
      out.push('no_metadata_header');
    } else {
      const id = header.match(/ID:\s*([a-f0-9-]+)/i)?.[1];
      if (id !== undefined && id !== uuid) out.push('id_mismatch');
    }
  }

  const readme = readText(path.join(testDir, 'README.md')) ?? '';
  const info = readText(path.join(testDir, `${uuid}_info.md`)) ?? '';
  if (!README_OVERVIEW.test(readme)) out.push('no_overview');
  if (!README_SCORE.test(readme) && !INFO_CARD_SCORE.test(info)) out.push('no_score');

  if (kitMarkers(testDir).some(n => n < MIN_KIT_VERSION)) out.push('kit_marker_below_min');

  try {
    if (embeddedFilesLeftOut(testDir).length > 0) out.push('embeds_left_out');
  } catch {
    // an unreadable folder has nothing to report here
  }
  return out;
}
