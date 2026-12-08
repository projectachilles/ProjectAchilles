import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readRegularFile } from '../boundedRead.js';

// Never point these tests at a device or a FIFO: if the guard broke, the
// test would hang or exhaust the runner's memory instead of failing.
const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bounded-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('readRegularFile', () => {
  it('reads a regular file up to and including the limit', () => {
    const f = path.join(tmp(), 'a.txt');
    fs.writeFileSync(f, 'héllo');
    expect(readRegularFile(f, Buffer.byteLength('héllo'))).toBe('héllo');
  });

  it('refuses a file over the limit without reading it', () => {
    const f = path.join(tmp(), 'big.txt');
    fs.writeFileSync(f, 'x'.repeat(65));
    expect(readRegularFile(f, 64)).toBeNull();
  });

  it('never follows a symlink, even to a regular file', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'target'), 'ok');
    fs.symlinkSync(path.join(d, 'target'), path.join(d, 'link'));
    expect(readRegularFile(path.join(d, 'link'), 64)).toBeNull();
  });

  it('a folder, a dangling link and a missing file are null', () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, 'folder'));
    fs.symlinkSync(path.join(d, 'nowhere'), path.join(d, 'dangling'));
    expect(readRegularFile(path.join(d, 'folder'), 64)).toBeNull();
    expect(readRegularFile(path.join(d, 'dangling'), 64)).toBeNull();
    expect(readRegularFile(path.join(d, 'missing'), 64)).toBeNull();
  });

  it('an empty file is an empty string', () => {
    const f = path.join(tmp(), 'empty');
    fs.writeFileSync(f, '');
    expect(readRegularFile(f, 64)).toBe('');
  });
});
