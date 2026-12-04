import { join } from 'path';
import { homedir } from 'os';
import pkg from '../../package.json';

/**
 * Set by the release when it compiles the binaries
 * (`bun build --define ACHILLES_CLI_VERSION='"<version>"'`); undefined when
 * the CLI runs from source.
 */
declare const ACHILLES_CLI_VERSION: string | undefined;

/** The stamped version (a leading `v` dropped) when it is one, else the package version. */
export function resolveVersion(stamped: unknown, fallback: string): string {
  if (typeof stamped !== 'string') return fallback;
  const version = stamped.replace(/^v/, '');
  return /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(version) ? version : fallback;
}

export const VERSION = resolveVersion(
  typeof ACHILLES_CLI_VERSION === 'undefined' ? undefined : ACHILLES_CLI_VERSION,
  pkg.version,
);
export const CLI_NAME = 'achilles';
export const CLI_DESCRIPTION = 'ProjectAchilles CLI — purple team platform management';

export const CONFIG_DIR = join(homedir(), '.achilles');
export const CONFIG_FILE = join(CONFIG_DIR, 'config.json');
export const AUTH_FILE = join(CONFIG_DIR, 'auth.json');
export const HISTORY_FILE = join(CONFIG_DIR, 'history');

export const DEFAULT_SERVER_URL = 'http://localhost:3000';
export const DEFAULT_PAGE_SIZE = 50;
export const DEFAULT_OUTPUT = 'pretty' as const;

export const USER_AGENT = `achilles-cli/${VERSION}`;

/** Token refresh margin — refresh 5 minutes before expiry */
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/**
 * The server caps the last access token of a sign-in at the sign-in's end, so
 * every token it can issue then is inside TOKEN_REFRESH_MARGIN_MS. A token
 * that ends within LAST_TOKEN_SLACK_MS of the sign-in is that last token: it
 * is used until LAST_TOKEN_MARGIN_MS before it expires, and after that the
 * sign-in has ended.
 */
export const LAST_TOKEN_SLACK_MS = 2000;
export const LAST_TOKEN_MARGIN_MS = 5000;

/** Device flow poll interval in milliseconds */
export const DEVICE_POLL_INTERVAL_MS = 2000;

/** Device code TTL in seconds */
export const DEVICE_CODE_TTL_SECONDS = 600;
