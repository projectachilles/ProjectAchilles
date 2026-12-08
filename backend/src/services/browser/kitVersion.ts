// The version of the shared test kit (logger, org resolver) a library carries.

import * as fs from 'fs';
import * as path from 'path';
import { readRegularFile } from './boundedRead.js';

/** Largest KIT_VERSION file read: it holds one number. */
const KIT_VERSION_MAX_BYTES = 64;

/** Largest test file (Go source, README, info card, kit file) the library checks read. */
export const TEST_FILE_MAX_BYTES = 16 * 1024 * 1024;

/** Oldest kit version a test may declare. */
export const MIN_KIT_VERSION = 1;

/** The repository's `KIT_VERSION` file: one positive integer, else null. */
export function readKitVersion(repoRoot: string): number | null {
  // Repository content, read on a request path: a regular file only, and short.
  const text = readRegularFile(path.join(repoRoot, 'KIT_VERSION'), KIT_VERSION_MAX_BYTES)?.trim();
  if (text === undefined || !/^\d+$/.test(text)) return null;
  const n = parseInt(text, 10);
  return n >= 1 ? n : null;
}

const MARKER = /^[ \t]*\/\/[ \t]*achilles-kit:[ \t]*(\d+)[ \t]*$/gm;

/** Every `// achilles-kit: <n>` in the kit files at the top level of a test folder. */
export function kitMarkers(testDir: string): number[] {
  let names: string[];
  try {
    names = fs.readdirSync(testDir);
  } catch {
    return [];
  }
  const found: number[] = [];
  for (const name of names) {
    if (!(/^test_logger.*\.go$/.test(name) || name === 'org_resolver.go')) continue;
    const file = path.join(testDir, name);
    // A link, a special file, an oversized or unreadable one: nothing to report.
    const text = readRegularFile(file, TEST_FILE_MAX_BYTES);
    if (text === null) continue;
    for (const m of text.matchAll(MARKER)) found.push(parseInt(m[1], 10));
  }
  return found;
}
