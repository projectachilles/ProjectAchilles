import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getBuildDir } from '../agent/testArtifacts.js';
import { sanitizeLibraryGitError } from '../browser/librarySources.js';

const FAILURE_FILE = 'last-build-failure.json';
const MAX_MESSAGE_CHARS = 20_000;

export interface BuildFailure {
  failedAt: string;
  message: string;
}

/**
 * Keep why a test's last build failed, on disk, so it outlives the process and
 * is visible from every cluster worker (job status lives in memory only).
 * The file is not in the build record, so the agent download route never
 * serves it. A build folder that does not exist is left alone: a failure that
 * happens before the folder is made must not create an empty one.
 */
export function recordBuildFailure(uuid: string, message: string): void {
  const dir = getBuildDir(uuid);
  if (!dir || !fs.existsSync(dir)) return;
  const body: BuildFailure = {
    failedAt: new Date().toISOString(),
    message: sanitizeLibraryGitError(message).slice(0, MAX_MESSAGE_CHARS),
  };
  const tmp = path.join(dir, `.last-build-failure.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 });
    fs.renameSync(tmp, path.join(dir, FAILURE_FILE));
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to remove */ }
    throw err;
  }
}

export function clearBuildFailure(uuid: string): void {
  const dir = getBuildDir(uuid);
  if (!dir) return;
  fs.rmSync(path.join(dir, FAILURE_FILE), { force: true });
}

export function readBuildFailure(uuid: string): BuildFailure | null {
  const dir = getBuildDir(uuid);
  if (!dir) return null;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, FAILURE_FILE), 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { failedAt, message } = parsed as Record<string, unknown>;
    if (typeof failedAt !== 'string' || typeof message !== 'string') return null;
    return { failedAt, message };
  } catch {
    return null;
  }
}
