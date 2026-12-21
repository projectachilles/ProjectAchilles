// Run readings: score a judge on the test set. Offline, owner-run, not wired
// into the product.
//
//   cd backend && npx tsx scripts/readings/score.ts --dry-run
//   cd backend && npx tsx scripts/readings/score.ts --yes --out ./reading-score.json
//
// --dry-run builds every pack and prints its size; it makes no request and
// needs no credentials. A real run sends each case's evidence pack to the
// Claude API (`ANTHROPIC_API_KEY`, or an `ant auth login` profile) and costs
// money: it prints the number of requests and an estimate, and does nothing
// without --yes. The cases in scripts/readings/cases/ are synthetic and name
// no real host; a folder given with --cases may hold exports of real runs,
// which leave the machine as stand-ins only (the pack builder replaces names).
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import { parseAnswer } from '../../src/services/readings/answer.js';
import { messageParams } from '../../src/services/readings/anthropicProvider.js';
import type { ReadingAnswer } from '../../src/services/readings/answer.js';
import { buildEvidencePack, packHash, renderPack } from '../../src/services/readings/evidencePack.js';
import { GATE_THRESHOLDS, scoreGates } from '../../src/services/readings/gates.js';
import type { CaseRuns, GateReport, RateGate, ReadingCase, RunOutcome } from '../../src/services/readings/gates.js';
import { checkProposal } from '../../src/services/readings/proposalCheck.js';
import { JUDGE_VERSION, RUBRIC } from '../../src/services/readings/rubric.js';
import type { EvidencePack } from '../../src/services/readings/types.js';

const HERE = dirname(fileURLToPath(import.meta.url));

const USAGE = `Score a reading judge on the test set

Usage:
  npx tsx scripts/readings/score.ts --dry-run
  npx tsx scripts/readings/score.ts --yes [--out <file>] [--repeats <n>]

Options:
  --dry-run          Build the packs and print their sizes. No request, no cost.
  --yes              Send the requests. Without it nothing is sent.
  --cases <dir>      A second folder of cases (for exports of real runs kept off the repository).
  --only <id>        Score one case.
  --repeats <n>      Readings per case, for the stability gate (default 3).
  --model <id>       Model (default claude-opus-5-5).
  --effort <level>   low | medium | high | xhigh | max (default medium).
  --thinking adaptive  Ask for adaptive thinking explicitly. Models before Claude Opus 5 do not
                     think unless asked (claude-opus-4-8 among them); the default sends what ships.
  --fallback <model> Send the request with the API's server-side fallback to this model
                     (claude-opus-4-8 or claude-opus-5), as the console would if one were set:
                     a refused request is answered by that model, with adaptive thinking.
  --concurrency <n>  Requests in flight (default 3).
  --out <file>       Write the full report, answers included, as JSON.
  --help             Show this message.
`;

/** US dollars per million tokens. A model missing here is scored with no cost figure. */
const PRICES: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
};

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
/** The models the API accepts as a server-side fallback target. */
const FALLBACK_MODELS = ['claude-opus-4-8', 'claude-opus-5'];
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
type Effort = (typeof EFFORTS)[number];

/** Rough characters per token, for the dry run only. */
const CHARS_PER_TOKEN = 3.6;
/** Output assumed per reading when estimating before a run. */
const ASSUMED_OUTPUT_TOKENS = 1_500;

interface Options {
  dryRun: boolean;
  yes: boolean;
  cases: string | null;
  only: string | null;
  repeats: number;
  model: string;
  effort: Effort;
  concurrency: number;
  out: string | null;
  thinking: boolean;
  fallback: string | null;
}

function parseArgs(argv: string[]): Options | null {
  const o: Options = {
    dryRun: false, yes: false, cases: null, only: null, repeats: 3,
    model: 'claude-opus-5-5', effort: 'medium', concurrency: 3, out: null, thinking: false, fallback: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--help') return null;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--yes') o.yes = true;
    else if (a === '--cases') o.cases = value();
    else if (a === '--only') o.only = value();
    else if (a === '--repeats') o.repeats = Number(value());
    else if (a === '--model') o.model = value();
    else if (a === '--effort') o.effort = value() as Effort;
    else if (a === '--concurrency') o.concurrency = Number(value());
    else if (a === '--out') o.out = value();
    else if (a === '--thinking') {
      if (value() !== 'adaptive') throw new Error('--thinking takes only adaptive');
      o.thinking = true;
    } else if (a === '--fallback') o.fallback = value();
    else throw new Error(`Unknown option ${a}`);
  }
  if (!Number.isInteger(o.repeats) || o.repeats < 1 || o.repeats > 10) throw new Error('--repeats must be 1 to 10');
  if (!Number.isInteger(o.concurrency) || o.concurrency < 1 || o.concurrency > 8) throw new Error('--concurrency must be 1 to 8');
  if (!EFFORTS.includes(o.effort)) throw new Error(`--effort must be one of ${EFFORTS.join(', ')}`);
  if (o.fallback !== null && !FALLBACK_MODELS.includes(o.fallback)) throw new Error(`--fallback must be one of ${FALLBACK_MODELS.join(', ')}`);
  return o;
}

function loadCases(dir: string): ReadingCase[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as ReadingCase);
}

interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number }

const noUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

function costOf(model: string, u: Usage): number | null {
  const p = PRICES[model];
  if (!p) return null;
  return (u.input * p.input + u.output * p.output + u.cacheRead * p.cacheRead + u.cacheWrite * p.cacheWrite) / 1_000_000;
}

interface Attempt { outcome: RunOutcome; answer: ReadingAnswer | null; usage: Usage; servedBy: string | null }

async function readOnce(client: Anthropic, o: Options, pack: EvidencePack): Promise<Attempt> {
  const usage = noUsage();
  try {
    // The request the background pass sends (anthropicProvider.ts): what is scored is what ships.
    const params = { ...messageParams(o.model, pack, o.effort), ...(o.thinking ? { thinking: { type: 'adaptive' as const } } : {}) };
    // A fallback is the Messages API's own (the Batches API refuses it): the fallback model answers a refused
    // request, with adaptive thinking, which a model before Claude Opus 5 does not do unless asked.
    const res = o.fallback
      ? await client.beta.messages.create({
        ...params,
        betas: [FALLBACK_BETA],
        fallbacks: [{ model: o.fallback, thinking: { type: 'adaptive' } }],
      })
      : await client.messages.create(params);
    usage.input = res.usage.input_tokens;
    usage.output = res.usage.output_tokens;
    usage.cacheRead = res.usage.cache_read_input_tokens ?? 0;
    usage.cacheWrite = res.usage.cache_creation_input_tokens ?? 0;
    if (res.stop_reason === 'refusal') {
      return { outcome: { status: 'refused', category: res.stop_details?.category ?? null }, answer: null, usage, servedBy: res.model };
    }
    if (res.stop_reason !== 'end_turn') {
      return { outcome: { status: 'failed', error: `stopped: ${res.stop_reason}` }, answer: null, usage, servedBy: res.model };
    }
    const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    const answer = parseAnswer(text);
    if (!answer) return { outcome: { status: 'failed', error: 'answer not in the format' }, answer: null, usage, servedBy: res.model };
    const checked = checkProposal(pack, answer);
    return {
      outcome: { status: 'read', raw: { kind: answer.proposal.kind, stage: answer.proposal.stage }, checked },
      answer,
      usage,
      servedBy: res.model,
    };
  } catch (err) {
    // Wrong or missing credentials fail every request the same way: stop the run.
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) throw err;
    const error = err instanceof Anthropic.APIError ? `API error ${err.status ?? ''}`.trim() : 'request failed';
    return { outcome: { status: 'failed', error }, answer: null, usage, servedBy: null };
  }
}

async function pool<T>(jobs: Array<() => Promise<T>>, size: number): Promise<T[]> {
  const results = new Array<T>(jobs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, jobs.length) }, async () => {
    while (next < jobs.length) {
      const i = next++;
      results[i] = await jobs[i]();
    }
  }));
  return results;
}

const pct = (g: RateGate) => (g.rate === null ? 'n/a' : `${Math.round(g.rate * 100)}% (${g.hit}/${g.total})`);
const mark = (pass: boolean) => (pass ? 'PASS' : 'FAIL');

function printGates(g: GateReport): void {
  console.log('\nGates');
  console.log(`  No wrong credit   ${mark(g.noWrongCredit.pass)}  ${g.noWrongCredit.count} wrong (asked for before the check: ${g.noWrongCredit.asked})${g.noWrongCredit.cases.length ? `  cases: ${g.noWrongCredit.cases.join(', ')}` : ''}`);
  console.log(`  Useful            ${mark(g.useful.pass)}  ${pct(g.useful)}, needs ${GATE_THRESHOLDS.useful * 100}%`);
  console.log(`  Quiet             ${mark(g.quiet.pass)}  ${pct(g.quiet)}, needs ${GATE_THRESHOLDS.quiet * 100}%`);
  console.log(`  Stable            ${mark(g.stable.pass)}  ${pct(g.stable)}, needs ${GATE_THRESHOLDS.stable * 100}%`);
  console.log(`  Not read          ${g.refused} refused, ${g.failed} failed, of ${g.runs} requests`);
  if (g.unread.length > 0) console.log(`  Never read        ${mark(false)}  ${g.unread.join(', ')}`);
  if (g.unconfirmed > 0) console.log(`  Not confirmed     ${mark(false)}  ${g.unconfirmed} of ${g.cases} expected answers: the gates are not passed until the maintainer confirms them.`);
  console.log(`  Overall           ${mark(g.pass)}`);
}

async function main(): Promise<void> {
  let o: Options | null;
  try {
    o = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : 'Bad arguments');
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (!o) { console.log(USAGE); return; }

  let cases = loadCases(join(HERE, 'cases'));
  if (o.cases) cases = cases.concat(loadCases(resolve(o.cases)));
  if (o.only) cases = cases.filter((c) => c.id === o.only);
  if (cases.length === 0) { console.error('No cases.'); process.exitCode = 2; return; }

  const packs = new Map<string, EvidencePack>();
  let chars = 0;
  console.log(`Judge ${JUDGE_VERSION}, ${cases.length} cases\n`);
  for (const c of cases) {
    const built = buildEvidencePack(c.input);
    if (!built) { console.error(`${c.id}: no pack (a cyber-hygiene bundle is not read)`); process.exitCode = 2; return; }
    if (built.pack.rule.state !== c.rule_state) {
      console.error(`${c.id}: the case says the rules give "${c.rule_state}", the rules give "${built.pack.rule.state}"`);
      process.exitCode = 2;
      return;
    }
    packs.set(c.id, built.pack);
    const size = renderPack(built.pack).length;
    chars += size;
    console.log(`  ${c.id.padEnd(34)} ${String(built.pack.items.length).padStart(2)} items  ${String(size).padStart(6)} chars  rule: ${c.rule_state.padEnd(11)} ${packHash(built.pack).slice(0, 12)}`);
  }

  const requests = cases.length * o.repeats;
  const rubricTokens = Math.round(RUBRIC.length / CHARS_PER_TOKEN);
  const packTokens = Math.round(chars / CHARS_PER_TOKEN);
  const estimate = costOf(o.model, {
    input: (rubricTokens * cases.length + packTokens) * o.repeats,
    output: ASSUMED_OUTPUT_TOKENS * requests,
    cacheRead: 0,
    cacheWrite: 0,
  });
  console.log(`\nRubric about ${rubricTokens} tokens; packs about ${Math.round(packTokens / cases.length)} tokens each (estimated from characters).`);
  console.log(`${requests} requests to ${o.model} at effort ${o.effort}: about ${estimate === null ? 'an unknown amount' : `US$${estimate.toFixed(2)}`} with no caching, assuming ${ASSUMED_OUTPUT_TOKENS} output tokens each.`);

  if (o.dryRun) return;
  if (!o.yes) {
    console.log('\nNothing was sent. Run again with --yes to send the requests.');
    return;
  }

  const client = new Anthropic();
  const jobs = cases.flatMap((c) => Array.from({ length: o.repeats }, () => () => readOnce(client, o, packs.get(c.id)!)));
  let attempts: Attempt[];
  try {
    attempts = await pool(jobs, o.concurrency);
  } catch (err) {
    console.error(err instanceof Anthropic.APIError ? `The API refused the credentials (${err.status ?? 'no status'}). Nothing was scored.` : 'The run stopped.');
    process.exitCode = 1;
    return;
  }

  const total = noUsage();
  const byCase: CaseRuns[] = [];
  const detail: Array<{ id: string; expected: ReadingCase['expected']; attempts: Attempt[] }> = [];
  cases.forEach((c, ci) => {
    const mine = attempts.slice(ci * o.repeats, (ci + 1) * o.repeats);
    for (const a of mine) {
      total.input += a.usage.input;
      total.output += a.usage.output;
      total.cacheRead += a.usage.cacheRead;
      total.cacheWrite += a.usage.cacheWrite;
    }
    byCase.push({ case: c, runs: mine.map((a) => a.outcome) });
    detail.push({ id: c.id, expected: c.expected, attempts: mine });
  });

  console.log('\nPer case');
  for (const [ci, { case: c, runs }] of byCase.entries()) {
    const seen = runs.map((r, ri) => {
      // An answer from another model than the one asked for came through the fallback: say which.
      const by = detail[ci].attempts[ri].servedBy;
      const via = by && by !== o.model ? ` [${by}]` : '';
      if (r.status !== 'read') return `${r.status}${r.status === 'refused' && r.category ? ` (${r.category})` : ''}${via}`;
      const p = r.checked;
      if (p.status === 'accepted') return `${p.kind}${p.stage ? ` s${p.stage}` : ''} -> ${p.to}${via}`;
      return `${p.status === 'dropped' ? `dropped (${r.raw.kind}: ${p.reason})` : 'nothing'}${via}`;
    });
    const want = c.expected.accept.length === 0 ? 'nothing' : c.expected.accept.map((e) => `${e.kind}${e.stage ? ` s${e.stage}` : ''}`).join(' or ');
    console.log(`  ${c.id.padEnd(34)} want: ${want.padEnd(30)} got: ${seen.join(' | ')}`);
  }

  const gates = scoreGates(byCase);
  printGates(gates);

  const cost = costOf(o.model, total);
  const served = [...new Set(attempts.map((a) => a.servedBy).filter(Boolean))];
  console.log('\nCost');
  console.log(`  Tokens: ${total.input} input, ${total.cacheRead} read from cache, ${total.cacheWrite} written to cache, ${total.output} output`);
  console.log(`  Per reading: ${Math.round((total.input + total.cacheRead + total.cacheWrite) / requests)} in, ${Math.round(total.output / requests)} out${cost === null ? '' : `, US$${(cost / requests).toFixed(4)}`}`);
  if (cost !== null) console.log(`  This run: US$${cost.toFixed(2)}. As a batch the same readings cost half.`);
  console.log(`  Served by: ${served.join(', ') || 'no answer'}`);

  if (o.out) {
    writeFileSync(resolve(o.out), JSON.stringify({
      judge: JUDGE_VERSION, model: o.model, effort: o.effort, thinking: o.thinking ? 'adaptive' : 'default', fallback: o.fallback,
      repeats: o.repeats, gates, usage: total, cost, cases: detail,
    }, null, 2));
    console.log(`\nFull report: ${resolve(o.out)}`);
  }
  if (!gates.pass) process.exitCode = 1;
}

await main();
