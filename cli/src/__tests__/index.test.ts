import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { thrown } = vi.hoisted(() => ({ thrown: { error: undefined as unknown } }));

// Only the error printing in main() is under test: dispatch throws what a test
// gives it, and no command module is registered.
vi.mock('../commands/registry.js', () => ({
  parseArgs: () => ({ command: 'status', subcommand: undefined, args: {}, flags: {}, globalFlags: {} }),
  dispatch: async () => { throw thrown.error; },
  printGlobalHelp: () => {},
  registerCommand: () => {},
  getCommand: () => undefined,
}));
vi.mock('../chat/launch.js', () => ({ launchChat: async () => {} }));

const { main } = await import('../index.js');
const { AuthError, SignInEndedError, RenewedUnusableError } = await import('../api/client.js');

// eslint-disable-next-line no-control-regex
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

class Exited extends Error {}

let printed: string[];
beforeEach(() => {
  printed = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { printed.push(plain(args.join(' '))); });
  // A real exit ends main() there; a mocked one that returned would fall through.
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Exited(String(code)); }) as never);
});
afterEach(() => { vi.restoreAllMocks(); });

async function output(error: unknown): Promise<string> {
  thrown.error = error;
  await expect(main(['status'])).rejects.toBeInstanceOf(Exited);
  return printed.join('\n');
}

describe('how an authentication error reads', () => {
  it('a sign-in that has ended says so once, then how to sign in', async () => {
    expect(await output(new SignInEndedError())).toBe(
      '\n  ✗ Your CLI sign-in has ended (it lasts 7 days).\n    Run achilles login to authenticate.\n',
    );
  });

  it('a renewal whose answer could not be used says so once, then how to sign in', async () => {
    expect(await output(new RenewedUnusableError())).toBe(
      '\n  ✗ The server renewed your sign-in, but the answer could not be used.\n    Run achilles login to authenticate.\n',
    );
  });

  it('plain "not authenticated" reads as it does today', async () => {
    expect(await output(new AuthError())).toBe(
      '\n  ✗ Not authenticated. Run `achilles login` first.\n    Run achilles login to authenticate.\n',
    );
  });

  it('a refusal that signing in again would not fix is not followed by the advice to sign in', async () => {
    expect(await output(new AuthError('This account is locked. Try again later.', false))).toBe(
      '\n  ✗ This account is locked. Try again later.\n',
    );
  });
});
