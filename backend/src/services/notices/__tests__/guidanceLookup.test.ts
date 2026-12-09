import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  resolveLibraryConfig,
  librarySourceRoots,
  registerLibraryRepositoryRoots,
  type LibraryConfig,
} from '../../browser/librarySources.js';
import { GitSyncService } from '../../browser/gitSyncService.js';
import { checkRepositoryRoot, clearRepositoryRoots, registerRepositoryRoot } from '../../browser/repositoryRoot.js';
import { createAdviceReader, setGuidanceRoots, orderForAdvice } from '../guidanceLookup.js';

const UUID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';

describe('guidanceLookup', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guidance-'));
  });
  afterEach(() => {
    setGuidanceRoots([]);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function addTest(root: string, uuid: string, guidance: string | null): string {
    const dir = path.join(root, 'intel-driven', uuid);
    fs.mkdirSync(dir, { recursive: true });
    if (guidance !== null) fs.writeFileSync(path.join(dir, `${uuid}_DEFENSE_GUIDANCE.md`), guidance);
    return dir;
  }
  const guide = (id: string, text: string) => `# Guidance\n\n### ${id} Something\n\n${text}\n`;

  it('finds a test in the first root that has it (an own test overrides the main library)', () => {
    const own = path.join(tmp, 'own');
    const main = path.join(tmp, 'main');
    addTest(own, UUID, guide('T1486', 'Own advice about backups.'));
    addTest(main, UUID, guide('T1486', 'Main advice about backups.'));
    setGuidanceRoots([own, main]);
    const advice = createAdviceReader()(UUID, ['T1486']);
    expect(advice?.excerpt).toContain('Own advice');
  });

  it('returns the excerpt for the first technique in advice order that has one, and names it', () => {
    const root = path.join(tmp, 'r');
    addTest(root, UUID, guide('T1059', 'Restrict scripting.'));
    setGuidanceRoots([root]);
    const advice = createAdviceReader()(UUID, ['T1486', 'T1059']);
    expect(advice?.techniqueId).toBe('T1059');
    expect(advice?.excerpt).toContain('Restrict scripting');
  });

  it('puts an Impact technique before an earlier Execution technique', () => {
    const root = path.join(tmp, 'r');
    addTest(root, UUID, `${guide('T1059', 'Restrict scripting.')}\n${guide('T1486', 'Keep offline backups.')}`);
    setGuidanceRoots([root]);
    expect(orderForAdvice(['T1059', 'T1486'])).toEqual(['T1486', 'T1059']);
    const advice = createAdviceReader()(UUID, ['T1059', 'T1486']);
    expect(advice?.techniqueId).toBe('T1486');
  });

  it('returns nulls when the guidance file has nothing for these techniques', () => {
    const root = path.join(tmp, 'r');
    addTest(root, UUID, guide('T1059', 'Restrict scripting.'));
    setGuidanceRoots([root]);
    expect(createAdviceReader()(UUID, ['T1486'])).toEqual({ techniqueId: null, excerpt: null });
  });

  it('returns null when no root holds the test, and does not throw when a root is missing', () => {
    const root = path.join(tmp, 'r');
    addTest(root, UUID, guide('T1059', 'x'));
    setGuidanceRoots([path.join(tmp, 'missing'), root]);
    const read = createAdviceReader();
    expect(read('00000000-0000-0000-0000-000000000000', ['T1059'])).toBeNull();
    expect(read(UUID, ['T1059'])?.techniqueId).toBe('T1059');
  });

  it('scans a root once and reads a guidance file once per reader', () => {
    const root = path.join(tmp, 'r');
    const dir = addTest(root, UUID, guide('T1059', 'First text.'));
    setGuidanceRoots([root]);
    const read = createAdviceReader();
    expect(read(UUID, ['T1059'])?.excerpt).toContain('First text');
    // Changes after the first read are not seen by the same reader.
    fs.writeFileSync(path.join(dir, `${UUID}_DEFENSE_GUIDANCE.md`), guide('T1059', 'Second text.'));
    fs.renameSync(dir, `${dir}-moved`);
    expect(read(UUID, ['T1059'])?.excerpt).toContain('First text');
    // A new reader scans again.
    expect(createAdviceReader()(UUID, ['T1059'])).toBeNull();
  });

  describe('repository roots in the cluster primary', () => {
    afterEach(() => {
      clearRepositoryRoots();
      vi.restoreAllMocks();
    });

    function configFor(ownClone: string): LibraryConfig {
      return resolveLibraryConfig(
        { CUSTOM_TESTS_REPO_URL: 'https://example.com/own/lib.git', TESTS_REPO_URL: '' },
        {
          mainClonePath: path.join(tmp, 'unused-main'),
          ownClonePath: ownClone,
          testsSourcePath: path.join(tmp, 'local'),
          customFolderPath: path.join(tmp, 'custom'),
        },
      );
    }

    it('refuses a tests_source that is a link out of the clone, and reads a real one', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const outside = path.join(tmp, 'outside');
      addTest(outside, UUID, guide('T1059', 'Outside text.'));
      const linked = path.join(tmp, 'clone-linked');
      fs.mkdirSync(linked, { recursive: true });
      fs.symlinkSync(outside, path.join(linked, 'tests_source'));

      const real = path.join(tmp, 'clone-real');
      const OTHER = 'b1b2c3d4-e5f6-7890-abcd-ef1234567891';
      addTest(path.join(real, 'tests_source'), OTHER, guide('T1059', 'Inside text.'));

      registerLibraryRepositoryRoots(configFor(linked));
      setGuidanceRoots(librarySourceRoots(configFor(linked)));
      expect(createAdviceReader()(UUID, ['T1059'])).toBeNull();
      expect(warn).toHaveBeenCalled();

      clearRepositoryRoots();
      registerLibraryRepositoryRoots(configFor(real));
      setGuidanceRoots(librarySourceRoots(configFor(real)));
      expect(createAdviceReader()(OTHER, ['T1059'])?.excerpt).toContain('Inside text');
    });

    it('registers the root and clone folder that cloneLibrary registers', () => {
      const clone = path.join(tmp, 'clone-x');
      const config = configFor(clone);
      const sync = new GitSyncService({ repoUrl: config.own!.url, branch: config.own!.branch, localPath: config.own!.localPath });
      registerLibraryRepositoryRoots(config);
      const registered = checkRepositoryRoot(sync.getTestsSourcePath());
      expect(registered.guarded).toBe(true);
      clearRepositoryRoots();
      registerRepositoryRoot(sync.getTestsSourcePath(), sync.getRepoPath());
      // Same observable result for an absent root as for the real registration.
      expect(checkRepositoryRoot(sync.getTestsSourcePath())).toEqual(registered);
    });
  });
});
