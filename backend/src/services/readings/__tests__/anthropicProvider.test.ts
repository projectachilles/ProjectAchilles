import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The SDK is replaced whole: no request leaves the test, and the error classes
// are the ones the provider tells apart.
const sdk = vi.hoisted(() => {
  class APIError extends Error {
    status?: number;
    constructor(status?: number) { super('raw provider text repeating the request: WS-014 sk-live-key'); this.status = status; }
  }
  class AuthenticationError extends APIError { constructor() { super(401); } }
  class PermissionDeniedError extends APIError { constructor() { super(403); } }
  class NotFoundError extends APIError { constructor() { super(404); } }
  class APIConnectionError extends APIError { constructor() { super(undefined); } }
  class APIConnectionTimeoutError extends APIConnectionError {}
  const calls = {
    options: [] as Array<Record<string, unknown>>,
    create: vi.fn(), model: vi.fn(), batchCreate: vi.fn(), batchRetrieve: vi.fn(), batchResults: vi.fn(),
  };
  class Anthropic {
    static APIError = APIError;
    static AuthenticationError = AuthenticationError;
    static PermissionDeniedError = PermissionDeniedError;
    static NotFoundError = NotFoundError;
    static APIConnectionError = APIConnectionError;
    static APIConnectionTimeoutError = APIConnectionTimeoutError;
    messages = { create: calls.create, batches: { create: calls.batchCreate, retrieve: calls.batchRetrieve, results: calls.batchResults } };
    models = { retrieve: calls.model };
    constructor(options: Record<string, unknown>) { calls.options.push(options); }
  }
  return { Anthropic, calls, APIError, AuthenticationError, PermissionDeniedError, NotFoundError, APIConnectionError, APIConnectionTimeoutError };
});
vi.mock('@anthropic-ai/sdk', () => ({ default: sdk.Anthropic }));

const { createAnthropicProvider, messageParams, outcomeOfMessage, userText, MAX_TOKENS } = await import('../anthropicProvider.js');
const { buildEvidencePack, renderPack } = await import('../evidencePack.js');
const { ANSWER_JSON_SCHEMA } = await import('../answer.js');
const { RUBRIC, TASK_LINE } = await import('../rubric.js');

const caseFile = fileURLToPath(new URL('../../../../scripts/readings/cases/tunnel-blocked-alert-names-stage.json', import.meta.url));
const pack = buildEvidencePack(JSON.parse(readFileSync(caseFile, 'utf8')).input)!.pack;
const KEY = 'sk-test-key-0123456789abcdef';
const message = (over: Record<string, unknown> = {}) => ({
  model: 'claude-opus-5-5', stop_reason: 'end_turn', stop_details: null,
  content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '{"a":' }, { type: 'text', text: '1}' }],
  usage: { input_tokens: 3500, output_tokens: 480, cache_read_input_tokens: 1100, cache_creation_input_tokens: null },
  ...over,
});
async function* lines(items: unknown[]) { for (const i of items) yield i; }

beforeEach(() => {
  sdk.calls.options.length = 0;
  for (const f of [sdk.calls.create, sdk.calls.model, sdk.calls.batchCreate, sdk.calls.batchRetrieve, sdk.calls.batchResults]) f.mockReset();
});

describe('the request a reading sends', () => {
  it('is the rubric as a cached system prompt, the pack as the one user turn, and the answer schema', () => {
    const p = messageParams('claude-opus-5-5', pack);
    expect(p).toEqual({
      model: 'claude-opus-5-5',
      max_tokens: MAX_TOKENS,
      system: [{ type: 'text', text: RUBRIC, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: `${TASK_LINE}\n\n${renderPack(pack)}` }],
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: ANSWER_JSON_SCHEMA } },
    });
    expect(userText(pack)).toBe(p.messages[0].content);
  });

  it('sets no thinking, sampling or fallback parameter', () => {
    const keys = Object.keys(messageParams('claude-opus-5-5', pack));
    expect(keys.sort()).toEqual(['max_tokens', 'messages', 'model', 'output_config', 'system']);
  });
});

describe('outcomeOfMessage', () => {
  it('joins the text blocks of a finished answer and reports the tokens', () => {
    expect(outcomeOfMessage(message() as never)).toEqual({
      status: 'answered', text: '{"a":1}', servedBy: 'claude-opus-5-5',
      usage: { input: 3500, output: 480, cacheRead: 1100, cacheWrite: 0 },
    });
  });

  it('reads a refusal as a refusal, never as text', () => {
    const o = outcomeOfMessage(message({ stop_reason: 'refusal', stop_details: { category: 'cyber' }, content: [{ type: 'text', text: 'partial' }] }) as never);
    expect(o).toMatchObject({ status: 'refused', category: 'cyber' });
    expect(o).not.toHaveProperty('text');
  });

  it('reads an answer cut off by the token limit as a failure', () => {
    expect(outcomeOfMessage(message({ stop_reason: 'max_tokens' }) as never)).toMatchObject({ status: 'failed', error: 'stopped: max_tokens' });
  });
});

describe('the Claude API provider', () => {
  it("uses the key from the settings, the provider's own host, and nothing from the environment", async () => {
    await createAnthropicProvider(KEY, 'claude-opus-5-5');
    // authToken null keeps ANTHROPIC_AUTH_TOKEN unread; a given baseURL and logLevel keep ANTHROPIC_BASE_URL
    // (the key and the evidence would go to that host) and ANTHROPIC_LOG (debug prints request bodies) unread.
    expect(sdk.calls.options[0]).toMatchObject({ apiKey: KEY, authToken: null, baseURL: 'https://api.anthropic.com', logLevel: 'warn' });
  });

  it('checks the key by looking the model up, and asks for no reading', async () => {
    sdk.calls.model.mockResolvedValue({ id: 'claude-opus-5-5' });
    const p = await createAnthropicProvider(KEY, 'claude-opus-5-5');
    expect(await p.check()).toEqual({ ok: true, model: 'claude-opus-5-5' });
    expect(sdk.calls.model).toHaveBeenCalledWith('claude-opus-5-5');
    expect(sdk.calls.create).not.toHaveBeenCalled();
  });

  it.each([
    ['a refused key', () => new sdk.AuthenticationError(), 'The provider refused the API key'],
    ['a key without permission', () => new sdk.PermissionDeniedError(), 'The provider refused the API key'],
    ['an unknown model', () => new sdk.NotFoundError(), 'The provider has no model named claude-opus-5-5'],
    ['a timeout', () => new sdk.APIConnectionTimeoutError(), 'Could not check the key: the request timed out'],
    ['a server error', () => new sdk.APIError(529), 'Could not check the key: the provider answered 529'],
  ])('says what is wrong on %s, in its own words', async (_name, err, text) => {
    sdk.calls.model.mockRejectedValue(err());
    const p = await createAnthropicProvider(KEY, 'claude-opus-5-5');
    expect(await p.check()).toEqual({ ok: false, error: text });
  });

  it('reads one pack with the shared request', async () => {
    sdk.calls.create.mockResolvedValue(message());
    const p = await createAnthropicProvider(KEY, 'claude-opus-5-5');
    expect(await p.read(pack)).toMatchObject({ status: 'answered', text: '{"a":1}' });
    expect(sdk.calls.create).toHaveBeenCalledWith(messageParams('claude-opus-5-5', pack));
  });

  it('reports a refused key apart from every other failure, and never the provider text', async () => {
    const p = await createAnthropicProvider(KEY, 'claude-opus-5-5');
    sdk.calls.create.mockRejectedValue(new sdk.AuthenticationError());
    expect(await p.read(pack)).toEqual({ status: 'credentials', error: 'The provider refused the API key' });
    sdk.calls.create.mockRejectedValue(new sdk.APIError(500));
    const failed = await p.read(pack);
    expect(failed).toMatchObject({ status: 'failed', error: 'the provider answered 500' });
    expect(JSON.stringify(failed)).not.toContain('WS-014');
    sdk.calls.create.mockRejectedValue(new sdk.APIConnectionError());
    expect(await p.read(pack)).toMatchObject({ status: 'failed', error: 'the provider could not be reached' });
    sdk.calls.create.mockRejectedValue(new TypeError('x'));
    expect(await p.read(pack)).toMatchObject({ status: 'failed', error: 'the request failed' });
  });

  it('sends a batch of the same requests, one per run id', async () => {
    sdk.calls.batchCreate.mockResolvedValue({ id: 'msgbatch_1' });
    const p = await createAnthropicProvider(KEY, 'claude-opus-5-5');
    expect(await p.submitBatch([{ id: 'run-a', pack }, { id: 'run-b', pack }])).toEqual({ ok: true, batchId: 'msgbatch_1' });
    // Never retried by the SDK: a retry after a timeout could create, and bill, a second batch.
    expect(sdk.calls.batchCreate).toHaveBeenCalledWith({
      requests: [
        { custom_id: 'run-a', params: messageParams('claude-opus-5-5', pack) },
        { custom_id: 'run-b', params: messageParams('claude-opus-5-5', pack) },
      ],
    }, { maxRetries: 0 });
    sdk.calls.batchCreate.mockRejectedValue(new sdk.PermissionDeniedError());
    expect(await p.submitBatch([{ id: 'run-a', pack }])).toEqual({ ok: false, credentials: true, error: 'The provider refused the API key' });
    sdk.calls.batchCreate.mockRejectedValue(new sdk.APIError(529));
    expect(await p.submitBatch([{ id: 'run-a', pack }])).toEqual({ ok: false, credentials: false, error: 'the provider answered 529' });
  });

  it('does not ask for the results of a batch still being worked on', async () => {
    sdk.calls.batchRetrieve.mockResolvedValue({ processing_status: 'in_progress' });
    const p = await createAnthropicProvider(KEY, 'claude-opus-5-5');
    expect(await p.collectBatch('msgbatch_1')).toEqual({ state: 'running' });
    expect(sdk.calls.batchResults).not.toHaveBeenCalled();
  });

  it('reads an ended batch line by line: answered, refused, errored, expired', async () => {
    sdk.calls.batchRetrieve.mockResolvedValue({ processing_status: 'ended' });
    sdk.calls.batchResults.mockResolvedValue(lines([
      { custom_id: 'a', result: { type: 'succeeded', message: message() } },
      { custom_id: 'b', result: { type: 'succeeded', message: message({ stop_reason: 'refusal', stop_details: { category: 'cyber' } }) } },
      { custom_id: 'c', result: { type: 'errored', error: { type: 'error', error: { type: 'invalid_request_error', message: 'raw text' } } } },
      { custom_id: 'd', result: { type: 'expired' } },
    ]));
    const p = await createAnthropicProvider(KEY, 'claude-opus-5-5');
    const got = await p.collectBatch('msgbatch_1');
    expect(got.state).toBe('ended');
    if (got.state !== 'ended') return;
    expect(got.outcomes.get('a')).toMatchObject({ status: 'answered', text: '{"a":1}' });
    expect(got.outcomes.get('b')).toMatchObject({ status: 'refused', category: 'cyber' });
    expect(got.outcomes.get('c')).toMatchObject({ status: 'failed', error: 'the provider answered invalid_request_error' });
    expect(got.outcomes.get('d')).toMatchObject({ status: 'failed', error: 'the batch request expired' });
    expect(JSON.stringify([...got.outcomes])).not.toContain('raw text');
  });

  it('tells a batch that is gone from one it could not ask about', async () => {
    const p = await createAnthropicProvider(KEY, 'claude-opus-5-5');
    sdk.calls.batchRetrieve.mockRejectedValue(new sdk.NotFoundError());
    expect(await p.collectBatch('x')).toEqual({ state: 'lost', error: 'the provider no longer has the batch' });
    sdk.calls.batchRetrieve.mockRejectedValue(new sdk.APIConnectionError());
    expect(await p.collectBatch('x')).toEqual({ state: 'unreachable', error: 'the provider could not be reached' });
    sdk.calls.batchRetrieve.mockRejectedValue(new sdk.AuthenticationError());
    expect(await p.collectBatch('x')).toEqual({ state: 'credentials', error: 'The provider refused the API key' });
  });
});
