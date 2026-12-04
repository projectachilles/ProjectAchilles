// The version of the shared test kit (logger, org resolver) a library carries.

import * as fs from 'fs';
import * as path from 'path';

/** Oldest kit version a test may declare. */
export const MIN_KIT_VERSION = 1;

/** The repository's `KIT_VERSION` file: one positive integer, else null. */
export function readKitVersion(repoRoot: string): number | null {
  try {
    const text = fs.readFileSync(path.join(repoRoot, 'KIT_VERSION'), 'utf8').trim();
    if (!/^\d+$/.test(text)) return null;
    const n = parseInt(text, 10);
    return n >= 1 ? n : null;
  } catch {
    return null;
  }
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
    try {
      if (!fs.lstatSync(file).isFile()) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(MARKER)) found.push(parseInt(m[1], 10));
    } catch {
      // unreadable kit file: nothing to report
    }
  }
  return found;
}
