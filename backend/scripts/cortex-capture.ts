// Cortex XDR capture. Owner-run, read-only, not wired into the product.
//
//   cd backend && npx tsx scripts/cortex-capture.ts --days 1 --out ./cortex-capture-1
//
// Reads the alerts of the last days and the posture lists, redacts them and
// writes alerts.json, summary.json, checks.json and posture.json. Credentials
// come from CORTEX_* only and are never printed or written. The client runs in
// read-only mode, in which it refuses its one write before anything is sent.
// Steps and what to make of the output: docs/cortex-live-runbook.md
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { captureCortexPosture } from '../src/services/cortex/capture/posture.js';
import type { CaptureAnswer } from '../src/services/cortex/capture/posture.js';
import { droppedFieldNames, redactCortexCapture } from '../src/services/cortex/capture/redact.js';
import { stripSecrets } from '../src/services/cortex/capture/secrets.js';
import type { CaptureSecrets } from '../src/services/cortex/capture/secrets.js';
import { summarizeCortexCapture } from '../src/services/cortex/capture/summary.js';
import { CortexApiError, CortexClient } from '../src/services/cortex/cortex-client.js';
import type { CortexWindow } from '../src/services/cortex/cortex-client.js';
import { fetchWindow } from '../src/services/cortex/sync.service.js';
import { describeError } from '../src/services/shared/networkError.js';
import type { CortexAlertsApi, CortexRawAlert, CortexTimeField } from '../src/types/cortex.js';

const USAGE = `Cortex XDR capture (read-only)

Usage, from the backend/ directory:
  npx tsx scripts/cortex-capture.ts --days <n> --out <dir>

Options:
  --days <n>    How many days back to read, 1 to 90. Required.
  --out <dir>   Output directory: new, or empty. Required.
  --help        Show this message.

Credentials come from the environment, never from arguments:
  CORTEX_API_URL, CORTEX_API_KEY_ID, CORTEX_API_KEY
  CORTEX_API_KEY_TYPE   advanced (default) or standard

The Viewer role is meant to be enough: no real tenant has confirmed it yet.
Read every output file before you pass it on.
`;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Credentials and the tenant's host, to strip from any error text; set once main() has read them. */
let secrets: CaptureSecrets = { plain: [], keyId: '' };
const errorText = (err: unknown): string => stripSecrets(describeError(err), secrets).slice(0, 400);

/** For the output, so a status or a count and never the message. */
async function answer(what: string, request: () => Promise<number>): Promise<CaptureAnswer> {
  try {
    const count = await request();
    process.stdout.write(`ok     ${what}: ${count}\n`);
    return { status: 'ok', count };
  } catch (err) {
    process.stdout.write(`failed ${what}: ${errorText(err)}\n`);
    return { status: err instanceof CortexApiError ? err.statusCode : 'error' };
  }
}

function parseArgs(argv: string[]): { days: number; out: string } | null {
  let days = NaN;
  let out = '';
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1] ?? '';
    if (argv[i] === '--days') days = Number(value);
    else if (argv[i] === '--out') out = value;
    // Not echoed: it could be a key given in the wrong place.
    else return null;
  }
  return Number.isInteger(days) && days >= 1 && days <= 90 && out !== '' && !out.startsWith('--') ? { days, out } : null;
}

/** Every alert once: a window that is split sends the alert on its border twice. */
async function readAlerts(client: CortexClient, window: CortexWindow): Promise<{ alerts: CortexRawAlert[]; fetched: number; duplicates: number }> {
  const byId = new Map<string, CortexRawAlert>();
  const withoutId: CortexRawAlert[] = [];
  const read = await fetchWindow(client, window, async (page) => {
    for (const alert of page) {
      const id: unknown = alert?.alert_id;
      if (typeof id === 'string' || typeof id === 'number') byId.set(String(id), alert);
      else withoutId.push(alert);
    }
  });
  return { ...read, alerts: [...byId.values(), ...withoutId] };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return;
  }
  const args = parseArgs(argv);
  const apiUrl = process.env.CORTEX_API_URL;
  const keyId = process.env.CORTEX_API_KEY_ID;
  const key = process.env.CORTEX_API_KEY;
  if (!args || !apiUrl || !keyId || !key) {
    const missing = [!apiUrl && 'CORTEX_API_URL', !keyId && 'CORTEX_API_KEY_ID', !key && 'CORTEX_API_KEY'].filter(Boolean);
    if (!args) process.stderr.write('Wrong or missing arguments.\n');
    if (missing.length > 0) process.stderr.write(`Not set: ${missing.join(', ')}\n`);
    process.stderr.write(`\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  secrets = { plain: [key], keyId };
  const outDir = resolve(args.out);
  if (existsSync(outDir) && readdirSync(outDir).length > 0) throw new Error('The output directory is not empty');

  const client = new CortexClient({
    api_url: apiUrl,
    api_key_id: keyId,
    api_key: key,
    key_type: process.env.CORTEX_API_KEY_TYPE === 'standard' ? 'standard' : 'advanced',
    permission_mode: 'read_only',
  });
  const host = new URL(client.baseUrl).hostname;
  secrets.plain.push(host, host.slice('api-'.length));
  const to = Date.now();
  const from = to - args.days * DAY_MS;

  // Which API version and time field the tenant answers, in the sync's order of preference.
  const alertsApi: Record<string, CaptureAnswer> = {};
  let window: CortexWindow | undefined;
  for (const api of ['v2', 'v1'] satisfies CortexAlertsApi[]) {
    for (const field of ['server_creation_time', 'creation_time'] satisfies CortexTimeField[]) {
      const got = await answer(`alerts ${api} by ${field}`, async () => (await client.searchAlerts({ from, to, field, offset: 0 }, api)).total);
      alertsApi[`${api} ${field}`] = got;
      if (got.status === 'ok') window ??= { from, to, field, api };
    }
  }
  const endpoints = await answer('endpoints, no filters', async () => (await client.listEndpoints(0)).total);
  if (!window) throw new Error('No version of the Alerts API answered: nothing to capture');

  const { alerts, fetched, duplicates } = await readAlerts(client, window);
  const { api } = window;

  // Questions that need a real alert.
  const first = alerts.find((a) => a?.alert_id !== undefined && a.alert_id !== null);
  const byStringId = first && await answer('one alert by its id as a string', async () => (await client.getAlertsByIds([String(first.alert_id)], api)).length);
  // A window that starts and ends at an alert's own time finds it only when both limits are inclusive.
  const atOneInstant: Record<string, CaptureAnswer> = {};
  for (const timeOf of ['detection_timestamp', 'local_insert_ts']) {
    const at = first?.[timeOf];
    if (typeof at !== 'number') continue;
    for (const field of ['server_creation_time', 'creation_time'] satisfies CortexTimeField[]) {
      const name = `${field} = ${timeOf}`;
      atOneInstant[name] = await answer(`alerts at one instant, ${name}`, async () => (await client.searchAlerts({ from: at, to: at, field, offset: 0 }, api)).total);
    }
  }

  // A read the tenant refuses or lacks leaves the others.
  const { posture, unknownFields } = await captureCortexPosture(client, answer);

  const redacted = redactCortexCapture(alerts);
  const files = {
    'alerts.json': redacted,
    'summary.json': summarizeCortexCapture(redacted),
    'checks.json': {
      days: args.days,
      alerts_api: alertsApi,
      read_with: `${window.api} ${window.field}`,
      fetched,
      duplicates,
      endpoints_without_filters: endpoints,
      alert_by_string_id: byStringId ?? null,
      alert_id_type: first ? typeof first.alert_id : null,
      at_one_instant: atOneInstant,
    },
    'posture.json': posture,
  };
  const texts = Object.entries(files).map(([name, content]) => [name, `${JSON.stringify(content, null, 2)}\n`] as const);
  if (texts.some(([, text]) => text.includes(key))) throw new Error('The output would hold the API key: nothing written');

  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  // 'wx': never into an existing file, whose permissions would stay as they are.
  for (const [name, text] of texts) writeFileSync(join(outDir, name), text, { mode: 0o600, flag: 'wx' });

  const dropped = [...droppedFieldNames(alerts), ...unknownFields];
  if (dropped.length > 0) process.stdout.write(`\nFields left out (names only, not in the output): ${dropped.join(', ')}\n`);
  process.stdout.write(`\nWrote ${redacted.length} redacted alert(s) to ${outDir}\nRead every file before you pass it on. Don't pass on this terminal output: error messages in it can hold what Cortex answered.\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`Capture failed: ${errorText(err)}\n`);
  process.exitCode = 1;
});
