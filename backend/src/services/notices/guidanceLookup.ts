// Remediation advice for the Finished email, found without the test catalog.
// The notice loop runs in the cluster primary, where `initCatalog` never runs,
// so a test's folder is found here from the library folders, by path.

import { listTestFolders } from '../browser/testFolders.js';
import { readDefenseGuidance, extractGuidanceExcerpt } from '../reports/guidanceExcerpt.js';
import { techniqueInfo } from '../../data/attackTechniques.js';
import type { Advice } from './finishedFindings.js';

let guidanceRoots: string[] = [];

/** The library folders, in precedence order (see `librarySourceRoots`). */
export function setGuidanceRoots(roots: string[]): void {
  guidanceRoots = [...roots];
}

/** Impact and Exfiltration techniques first, then the rest in the given order. */
export function orderForAdvice(techniques: string[]): string[] {
  const urgent = (id: string) => {
    const tactics = techniqueInfo(id)?.tactics ?? [];
    return tactics.includes('impact') || tactics.includes('exfiltration');
  };
  return [...techniques.filter(urgent), ...techniques.filter(id => !urgent(id))];
}

/** One reader per email: scans each root at most once, reads each guidance file at most once. */
export function createAdviceReader(): (testUuid: string, techniques: string[]) => Advice | null {
  const roots = [...guidanceRoots];
  let dirs: Map<string, string> | null = null;
  const guidance = new Map<string, string | null>();

  const dirOf = (uuid: string): string | undefined => {
    if (!dirs) {
      dirs = new Map();
      for (const root of roots) {
        for (const folder of listTestFolders(root)) {
          if (!dirs.has(folder.uuid)) dirs.set(folder.uuid, folder.dir);
        }
      }
    }
    return dirs.get(uuid);
  };

  return (testUuid, techniques) => {
    const dir = dirOf(testUuid);
    if (!dir) return null;
    if (!guidance.has(testUuid)) guidance.set(testUuid, readDefenseGuidance(dir, testUuid));
    const markdown = guidance.get(testUuid);
    if (markdown) {
      for (const techniqueId of orderForAdvice(techniques)) {
        const excerpt = extractGuidanceExcerpt(markdown, techniqueId);
        if (excerpt) return { techniqueId, excerpt };
      }
    }
    return { techniqueId: null, excerpt: null };
  };
}
