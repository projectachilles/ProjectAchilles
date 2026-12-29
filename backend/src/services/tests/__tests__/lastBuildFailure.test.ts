import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AppError } from '../../../middleware/error.middleware.js';

// The build service fixes its folder when it is imported, so the home folder is replaced before that.
const { home } = vi.hoisted(() => ({ home: `${process.env.TMPDIR || '/tmp'}/lbf-${process.pid}-${Date.now()}` }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => home, default: { ...actual, homedir: () => home } };
});

const { servableBinaryNames } = await import('../../agent/testArtifacts.js');
const { BuildService, BuildError, BuildSupersededError } = await import('../buildService.js');
const { recordBuildFailure, clearBuildFailure, readBuildFailure } = await import('../lastBuildFailure.js');

const UUID = '11111111-2222-4333-8444-555555555555';

function buildDir(uuid = UUID): string {
  return path.join(home, '.projectachilles', 'builds', uuid);
}

function newService() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new BuildService({} as any, [home]);
}

beforeEach(() => {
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
    const marker = () => path.join(buildDir(), '.building');
    /** A build whose compile step is `run`; the marker, the record and the release are the real ones. */
    function serviceBuilding(run: () => Promise<unknown>) {
      const svc = newService();
      const inner = svc as unknown as { findTestDir: () => string; runBuild: () => Promise<unknown> };
      vi.spyOn(inner, 'findTestDir').mockReturnValue(home);
      vi.spyOn(inner, 'runBuild').mockImplementation(run);
      return svc;
    }

    it('records a BuildError', async () => {
      const svc = serviceBuilding(async () => { throw new BuildError('compile failed'); });
      await expect(svc.startBuild(UUID).promise).rejects.toThrow('compile failed');
      expect(readBuildFailure(UUID)?.message).toBe('compile failed');
      expect(fs.existsSync(marker())).toBe(false);
    });

    it('clears after a successful build', async () => {
      recordBuildFailure(UUID, 'old');
      await serviceBuilding(async () => ({})).startBuild(UUID).promise;
      expect(readBuildFailure(UUID)).toBeNull();
    });

    it.each([
      ['a failure is recorded', async () => { throw new BuildError('compile failed'); }],
      ['the record is cleared', async () => ({})],
    ])('%s before the marker is released, so a build in another process can\'t start in between', async (_name, run) => {
      recordBuildFailure(UUID, 'old');
      const svc = serviceBuilding(run);
      const inner = svc as unknown as { releaseBuildMarker: (...a: unknown[]) => void };
      const release = inner.releaseBuildMarker.bind(svc);
      let atRelease: string | null | undefined;
      vi.spyOn(inner, 'releaseBuildMarker').mockImplementation((...a) => { atRelease = readBuildFailure(UUID)?.message ?? null; release(...a); });
      await svc.startBuild(UUID).promise.catch(() => undefined);
      expect(atRelease).toBe(readBuildFailure(UUID)?.message ?? null);
      expect(atRelease).not.toBe('old');
    });

    it('a build that lost its marker leaves the newer build\'s record alone', async () => {
      const svc = serviceBuilding(async () => {
        fs.writeFileSync(marker(), JSON.stringify({ token: 'another process' }));
        recordBuildFailure(UUID, 'newer');
        throw new BuildError('older');
      });
      await expect(svc.startBuild(UUID).promise).rejects.toThrow();
      expect(readBuildFailure(UUID)?.message).toBe('newer');
    });

    it('superseded builds record nothing', async () => {
      const svc = serviceBuilding(async () => { throw new BuildSupersededError(); });
      await expect(svc.startBuild(UUID).promise).rejects.toThrow(/superseded/);
      expect(readBuildFailure(UUID)).toBeNull();
    });

    it('a build-in-progress conflict records nothing', async () => {
      fs.writeFileSync(marker(), JSON.stringify({ token: 'another process', host: os.hostname(), pid: process.pid }));
      const svc = serviceBuilding(async () => ({}));
      await expect(svc.startBuild(UUID).promise).rejects.toBeInstanceOf(AppError);
      expect(readBuildFailure(UUID)).toBeNull();
    });
  });
});
