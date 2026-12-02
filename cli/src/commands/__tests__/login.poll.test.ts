import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { saveMock } = vi.hoisted(() => ({ saveMock: vi.fn() }));

vi.mock('../../config/constants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/constants.js')>();
  return { ...actual, DEVICE_POLL_INTERVAL_MS: 10 };
});
vi.mock('../../config/store.js', () => ({
  getServerUrl: () => 'https://console.example.test',
  getActiveProfile: () => ({ name: 'default' }),
}));
vi.mock('../../auth/token-store.js', () => ({
  saveTokens: saveMock,
  clearTokens: vi.fn(),
  loadTokens: () => null,
}));

const { getCommand } = await import('../registry.js');
await import('../login.js');

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const device = () => ({
  success: true,
  data: {
    device_code: 'dev',
    verification_url: 'https://console.example.test/cli',
    user_code: 'ABCD',
    // Short, so a run that exits (the mocked exit returns) ends at the deadline.
    expires_at: new Date(Date.now() + 400).toISOString(),
  },
});
const TOKENS = {
  success: true,
  data: {
    access_token: 'a', refresh_token: 'r', expires_at: '2030-01-01T00:00:00.000Z',
    session_expires_at: '2030-01-08T00:00:00.000Z', user_id: 'u', org_id: 'o',
  },
};

function run(pollAnswers: Array<() => Response>) {
  const polls = [...pollAnswers];
  const lines: string[] = [];
  const output = {
    raw: (s: string) => { lines.push(s); },
    warn: (s: string) => { lines.push(s); },
    error: (s: string) => { lines.push(s); },
    success: (s: string) => { lines.push(s); },
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url).endsWith('/device-code')) return json(200, device());
    return polls.shift()!();
  }));
  // The handler's own try/catch would swallow a throwing exit, so it only records.
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const handler = getCommand('login')!.handler as (ctx: unknown) => Promise<void>;
  return { lines, exit, go: () => handler({ output, flags: {}, args: {} }) };
}

beforeEach(() => saveMock.mockReset());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('login poll', () => {
  it('keeps polling after a 503 and finishes on the next 200, saving session_expires_at', async () => {
    const t = run([
      () => json(202, {}),
      () => json(503, { success: false, error: 'cannot check' }),
      () => json(503, { success: false, error: 'cannot check' }),
      () => json(200, TOKENS),
    ]);
    await t.go();
    expect(t.exit).not.toHaveBeenCalled();
    expect(saveMock).toHaveBeenCalledWith(expect.objectContaining({
      refresh_token: 'r', session_expires_at: '2030-01-08T00:00:00.000Z',
    }));
    expect(t.lines.filter((l) => l.includes('The server cannot confirm sign-ins right now. Still waiting')).length).toBe(1);
  });

  it('still exits on a 410', async () => {
    const t = run([() => json(410, { success: false, error: 'expired' })]);
    await t.go();
    expect(t.exit).toHaveBeenCalledWith(1);
    expect(t.lines.join('')).toContain('Device code expired');
    expect(saveMock).not.toHaveBeenCalled();
  });

  it('still exits on another status such as 500', async () => {
    const t = run([() => json(500, { success: false, error: 'boom' })]);
    await t.go();
    expect(t.exit).toHaveBeenCalledWith(1);
    expect(t.lines.join('')).toContain('Server error (HTTP 500)');
    expect(saveMock).not.toHaveBeenCalled();
  });
});
