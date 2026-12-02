import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { configFor, startFakeProvider } from '../../__tests__/helpers/fakeOidcProvider.js';
import type { FakeProvider } from '../../__tests__/helpers/fakeOidcProvider.js';
import type { OidcClient } from '../../services/auth/oidcClient.js';

// The modules under test read the mode while they load. The transaction
// cookie is sealed with ENCRYPTION_SECRET from the environment.
const saved = vi.hoisted(() => {
  const secret = process.env.ENCRYPTION_SECRET;
  process.env.AUTH_MODE = 'oidc';
  process.env.ENCRYPTION_SECRET = 'w'.repeat(32);
  return { secret };
});
vi.mock('@clerk/express', () => { throw new Error('Clerk was loaded in OIDC mode'); });
vi.mock('@clerk/backend', () => { throw new Error('Clerk was loaded in OIDC mode'); });

// database.ts works out ~/.projectachilles from os.homedir() when it is
// imported: a home folder that does not exist, so nothing here can reach the
// real data folder. The os module is replaced, never the HOME variable.
const fakeHome = vi.hoisted(() => `${process.env.TMPDIR ?? '/tmp'}/pa-callback-lock-home-${process.pid}`);
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const homedir = () => fakeHome;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

// The process under test reads and writes the database file through `conn`.
let conn: Database.Database;
vi.mock('../../services/agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agent/database.js')>()),
  getDatabase: () => conn,
}));

const { initializeTables } = await import('../../services/agent/database.js');
const { createAuthRouter } = await import('../auth.routes.js');
const { createOidcClient } = await import('../../services/auth/oidcClient.js');
const { setAuthConfigForTests } = await import('../../services/auth/authConfig.js');

// Another process, in a thread of its own so that it can let go of the write
// lock while this thread waits on it: better-sqlite3 waits for a lock
// synchronously, so a timer on this thread could never release it.
const OTHER_PROCESS = `
const { parentPort, workerData } = require('node:worker_threads');
const Database = require(workerData.sqlite);
const db = new Database(workerData.file);
db.pragma('busy_timeout = 5000');
db.exec('CREATE TABLE IF NOT EXISTS other_process_writes (at INTEGER)');
parentPort.on('message', (msg) => {
  db.exec('BEGIN IMMEDIATE');
  db.prepare('INSERT INTO other_process_writes (at) VALUES (?)').run(Date.now());
  parentPort.postMessage('locked');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, msg.holdMs);
  db.exec('COMMIT');
  parentPort.postMessage('released');
});
`;

const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'pa-callback-lock-'));
let fileNo = 0;
let other: Worker;
let p: FakeProvider;
let error: MockInstance<typeof console.error>;

// The other process takes the write lock, writes, and holds it for `holdMs`
// before it commits. Resolves once the lock is held.
function otherProcessHoldsWriteLock(holdMs: number): Promise<void> {
  return new Promise((resolve) => {
    const onMessage = (m: unknown) => {
      if (m !== 'locked') return;
      other.off('message', onMessage);
      resolve();
    };
    other.on('message', onMessage);
    other.postMessage({ holdMs });
  });
}

beforeEach(async () => {
  const file = path.join(dir, `agents-${(fileNo += 1)}.db`);
  conn = new Database(file);
  conn.pragma('journal_mode = WAL');
  conn.pragma('foreign_keys = ON');
  conn.pragma('busy_timeout = 5000');
  initializeTables(conn);
  const sqlite = createRequire(import.meta.url).resolve('better-sqlite3');
  other = new Worker(OTHER_PROCESS, { eval: true, workerData: { file, sqlite } });
  await new Promise<void>((resolve, reject) => { other.once('online', () => resolve()); other.once('error', reject); });
  p = await startFakeProvider();
  p.setUser({ sub: 's1', name: 'Ana', email: 'ana@example.org', roles: ['admin'] });
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  setAuthConfigForTests(null);
  await other.terminate();
  conn.close();
  await p.close();
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.AUTH_MODE;
  if (saved.secret === undefined) delete process.env.ENCRYPTION_SECRET;
  else process.env.ENCRYPTION_SECRET = saved.secret;
});

describe('the callback while another process holds the write lock', () => {
  it('waits for the lock and completes the sign-in, instead of failing at once', async () => {
    const config = configFor(p);
    setAuthConfigForTests(config);
    const real = createOidcClient(config);
    // The provider's answer arrives while the other process is writing: the
    // callback's transaction starts with the lock held elsewhere.
    const client: OidcClient = {
      ...real,
      async completeSignIn(callbackUrl, tx) {
        const identity = await real.completeSignIn(callbackUrl, tx);
        await otherProcessHoldsWriteLock(300);
        return identity;
      },
    };
    const app = express();
    app.use('/api/auth', createAuthRouter(config, { client }));
    const agent = request.agent(app);

    const start = await agent.get('/api/auth/oidc/login').query({ returnTo: '/tests' });
    const cb = new URL(await p.authorize(start.headers.location));
    const res = await agent.get(cb.pathname + cb.search);

    expect(error.mock.calls.flat().join('\n')).not.toMatch(/Completing a sign-in failed/);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/tests');
    // The user and the session were written, after the other process's write.
    expect(conn.prepare('SELECT COUNT(*) AS n FROM auth_users').get()).toEqual({ n: 1 });
    expect(conn.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get()).toEqual({ n: 1 });
    expect(conn.prepare('SELECT COUNT(*) AS n FROM other_process_writes').get()).toEqual({ n: 1 });
  });
});
