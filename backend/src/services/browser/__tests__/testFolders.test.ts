import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { listTestFolders } from '../testFolders.js';
import { makeLibraryFixture } from './fixtures/libraryFixture.js';

const tmp: string[] = [];
function temp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'testfolders-'));
  tmp.push(d);
  return d;
}
afterEach(() => {
  while (tmp.length) fs.rmSync(tmp.pop()!, { recursive: true, force: true });
});

const U1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

describe('listTestFolders', () => {
  it('lists a categorical library in category order with the category', () => {
    const root = path.join(temp(), 'tests_source');
    fs.mkdirSync(root);
    const { listed } = makeLibraryFixture(root);
    const got = listTestFolders(root);
    expect(got.map(f => f.uuid)).toEqual(listed);
    expect(got.length).toBe(3);
    for (const f of got) {
      expect(f.dir).toBe(path.join(root, f.category!, f.uuid));
    }
    expect(got.map(f => f.category)).toEqual(['cyber-hygiene', 'cyber-hygiene', 'intel-driven']);
  });

  it('does not list a root UUID folder beside categories, symlinks, near-UUIDs, files or other folders', () => {
    const root = path.join(temp(), 'tests_source');
    fs.mkdirSync(root);
    makeLibraryFixture(root);
    const uuids = listTestFolders(root).map(f => f.uuid);
    for (const bad of ['44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555',
      '66666666-6666-4666-8666-666666666666', '77777777-7777-4777-8777-777777777777',
      '88888888-8888-4888-8888-888888888888', '11111111-1111-4111-8111-11111111111']) {
      expect(uuids).not.toContain(bad);
    }
  });

  it('lists a flat library with a null category', () => {
    const root = temp();
    fs.mkdirSync(path.join(root, U1));
    fs.mkdirSync(path.join(root, U2));
    fs.mkdirSync(path.join(root, 'notes'));
    fs.writeFileSync(path.join(root, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'), 'x');
    const got = listTestFolders(root);
    expect(got.map(f => f.uuid).sort()).toEqual([U1, U2]);
    expect(got.every(f => f.category === null)).toBe(true);
  });

  it('returns [] for a missing root', () => {
    expect(listTestFolders(path.join(temp(), 'nope'))).toEqual([]);
  });

  it('returns [] for a refused root (a symlink inside a registered clone)', async () => {
    const { registerRepositoryRoot, clearRepositoryRoots } = await import('../repositoryRoot.js');
    const clone = temp();
    const real = path.join(clone, 'real');
    fs.mkdirSync(path.join(real, U1), { recursive: true });
    const root = path.join(clone, 'tests_source');
    fs.symlinkSync(real, root);
    registerRepositoryRoot(root, clone);
    try {
      expect(listTestFolders(root)).toEqual([]);
    } finally {
      clearRepositoryRoots();
    }
  });
});
