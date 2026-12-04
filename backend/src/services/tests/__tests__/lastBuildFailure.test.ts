import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { servableBinaryNames } from '../../agent/testArtifacts.js';
import { BuildService, BuildError, BuildSupersededError } from '../buildService.js';
import { recordBuildFailure, clearBuildFailure, readBuildFailure } from '../lastBuildFailure.js';
import { AppError } from '../../../middleware/error.middleware.js';

const UUID = '11111111-2222-4333-8444-555555555555';
let home: string;

function buildDir(uuid = UUID): string {
  return path.join(home, '.projectachilles', 'builds', uuid);
}

function newService(): BuildService {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new BuildService({} as any, [home]);
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'lbf-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  fs.mkdirSync(buildDir(), { recursive: true });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('last build failure', () => {
  it('records a failed build', () => {
    recordBuildFailure(UUID, 'go build: undefined: foo');
    const failure = readBuildFailure(UUID);
    expect(failure?.message).toBe('go build: undefined: foo');
    expect(Number.isNaN(Date.parse(failure!.failedAt))).toBe(false);
    const file = path.join(buildDir(), 'last-build-failure.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(buildDir()).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('caps the message at 20,000 characters', () => {
    recordBuildFailure(UUID, 'x'.repeat(30000));
    expect(readBuildFailure(UUID)!.message.length).toBe(20000);
  });

  it('returns null for a missing or damaged file', () => {
    expect(readBuildFailure(UUID)).toBeNull();
    const file = path.join(buildDir(), 'last-build-failure.json');
    fs.writeFileSync(file, '{nope');
    expect(readBuildFailure(UUID)).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ failedAt: 'x' }));
    expect(readBuildFailure(UUID)).toBeNull();
  });

  it('writes nothing when the build folder does not exist', () => {
    const other = '99999999-2222-4333-8444-555555555555';
    recordBuildFailure(other, 'boom');
    expect(fs.existsSync(buildDir(other))).toBe(false);
  });

  it('clears the record', () => {
    recordBuildFailure(UUID, 'boom');
    clearBuildFailure(UUID);
    expect(readBuildFailure(UUID)).toBeNull();
    expect(() => clearBuildFailure(UUID)).not.toThrow();
  });

  it('failure file is not servable', () => {
    recordBuildFailure(UUID, 'boom');
    expect(servableBinaryNames({}, UUID)).not.toContain('last-build-failure.json');
    expect(servableBinaryNames({ filename: UUID }, UUID)).not.toContain('last-build-failure.json');
  });

  it('an id that is not a folder name writes nothing', () => {
    const outside = path.join(home, '.projectachilles', 'builds', '..', 'last-build-failure.json');
    for (const id of ['..', '../x', 'a/b', '']) {
      expect(() => recordBuildFailure(id, 'boom')).not.toThrow();
      expect(readBuildFailure(id)).toBeNull();
      expect(() => clearBuildFailure(id)).not.toThrow();
    }
    expect(fs.existsSync(outside)).toBe(false);
  });

  describe('through startBuild', () => {
    it('records a BuildError', async () => {
      const svc = newService();
      vi.spyOn(svc as unknown as { buildAndSign: () => Promise<unknown> }, 'buildAndSign').mockRejectedValue(new BuildError('compile failed'));
      await expect(svc.startBuild(UUID).promise).rejects.toThrow('compile failed');
      expect(readBuildFailure(UUID)?.message).toBe('compile failed');
    });

    it('clears after a successful build', async () => {
      recordBuildFailure(UUID, 'old');
      const svc = newService();
      vi.spyOn(svc as unknown as { buildAndSign: () => Promise<unknown> }, 'buildAndSign').mockResolvedValue({});
      await svc.startBuild(UUID).promise;
      expect(readBuildFailure(UUID)).toBeNull();
    });

    it('superseded builds record nothing', async () => {
      const svc = newService();
      vi.spyOn(svc as unknown as { buildAndSign: () => Promise<unknown> }, 'buildAndSign').mockRejectedValue(new BuildSupersededError());
      await expect(svc.startBuild(UUID).promise).rejects.toThrow(/superseded/);
      expect(readBuildFailure(UUID)).toBeNull();
    });

    it('a build-in-progress conflict records nothing', async () => {
      const svc = newService();
      vi.spyOn(svc as unknown as { buildAndSign: () => Promise<unknown> }, 'buildAndSign').mockRejectedValue(new AppError('Build in progress for this test', 409));
      await expect(svc.startBuild(UUID).promise).rejects.toThrow(/in progress/);
      expect(readBuildFailure(UUID)).toBeNull();
    });
  });
});
