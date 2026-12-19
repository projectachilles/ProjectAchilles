// Run readings through the Claude API. The one module under src/ that names the
// SDK, and it loads it on first use, so an install with readings off never does.
//
// The request is built in one place (`messageParams`) for the pass and for the
// scoring script: what the gates measured is what the pass sends.

import type Anthropic from '@anthropic-ai/sdk';
import type { Message, MessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/messages';
import { ANSWER_JSON_SCHEMA } from './answer.js';
import { RUN_READINGS_EFFORT } from './config.js';
import { renderPack } from './evidencePack.js';
import { noUsage } from './provider.js';
import type { BatchRequest, BatchState, BatchSubmission, ProviderOutcome, ReadingProvider, Usage } from './provider.js';
import { RUBRIC, TASK_LINE } from './rubric.js';
import type { EvidencePack } from './types.js';

/** Room for the model's thinking and an answer of a few hundred words. */
export const MAX_TOKENS = 8_000;
const REQUEST_TIMEOUT_MS = 120_000;
const API_BASE_URL = 'https://api.anthropic.com';
/** A batch's request ids: the task id must fit the provider's rule for them. */
export const BATCH_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** The text sent as the user turn. */
export function userText(pack: EvidencePack): string {
  return `${TASK_LINE}\n\n${renderPack(pack)}`;
}

export function messageParams(model: string, pack: EvidencePack, effort: Effort = RUN_READINGS_EFFORT): MessageCreateParamsNonStreaming {
  return {
    model,
    max_tokens: MAX_TOKENS,
    // The rubric is the same bytes on every request, so it is the cached prefix.
    system: [{ type: 'text', text: RUBRIC, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: userText(pack) }],
    output_config: { effort, format: { type: 'json_schema', schema: ANSWER_JSON_SCHEMA as unknown as Record<string, unknown> } },
  };
}

function usageOf(message: Message): Usage {
  return {
    input: message.usage.input_tokens,
    output: message.usage.output_tokens,
    cacheRead: message.usage.cache_read_input_tokens ?? 0,
    cacheWrite: message.usage.cache_creation_input_tokens ?? 0,
  };
}

/** A finished message as an outcome. A refusal or a cut-off answer is never read as text. */
export function outcomeOfMessage(message: Message): ProviderOutcome {
  const usage = usageOf(message);
  const servedBy = message.model ?? null;
  if (message.stop_reason === 'refusal') {
    return { status: 'refused', category: message.stop_details?.category ?? null, usage, servedBy };
  }
  if (message.stop_reason !== 'end_turn') {
    return { status: 'failed', error: `stopped: ${message.stop_reason ?? 'unknown'}`, usage, servedBy };
  }
  const text = message.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
  return { status: 'answered', text, usage, servedBy };
}

type Sdk = typeof import('@anthropic-ai/sdk');

/**
 * An error as a short fixed text: the status and nothing the provider wrote,
 * because its message can repeat parts of the request.
 */
function errorText(sdk: Sdk, err: unknown): string {
  if (err instanceof sdk.default.APIConnectionTimeoutError) return 'the request timed out';
  if (err instanceof sdk.default.APIConnectionError) return 'the provider could not be reached';
  if (err instanceof sdk.default.APIError) return `the provider answered ${err.status ?? 'an error'}`;
  return 'the request failed';
}

function credentialsRefused(sdk: Sdk, err: unknown): boolean {
  return err instanceof sdk.default.AuthenticationError || err instanceof sdk.default.PermissionDeniedError;
}

const CREDENTIALS_ERROR = 'The provider refused the API key';

export async function createAnthropicProvider(apiKey: string, model: string): Promise<ReadingProvider> {
  const sdk: Sdk = await import('@anthropic-ai/sdk');
  // The key from the settings only, sent to the provider's own host only: never a token, a host or a log
  // level the process environment happens to hold (ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL, ANTHROPIC_LOG:
  // the debug level prints request bodies, which are the evidence).
  const client: Anthropic = new sdk.default({
    apiKey, authToken: null, baseURL: API_BASE_URL, logLevel: 'warn', timeout: REQUEST_TIMEOUT_MS, maxRetries: 2,
  });

  return {
    async check() {
      try {
        const info = await client.models.retrieve(model);
        return { ok: true, model: info.id };
      } catch (err) {
        if (credentialsRefused(sdk, err)) return { ok: false, error: CREDENTIALS_ERROR };
        if (err instanceof sdk.default.NotFoundError) return { ok: false, error: `The provider has no model named ${model}` };
        return { ok: false, error: `Could not check the key: ${errorText(sdk, err)}` };
      }
    },

    async read(pack) {
      try {
        return outcomeOfMessage(await client.messages.create(messageParams(model, pack)));
      } catch (err) {
        if (credentialsRefused(sdk, err)) return { status: 'credentials', error: CREDENTIALS_ERROR };
        return { status: 'failed', error: errorText(sdk, err), usage: noUsage(), servedBy: null };
      }
    },

    async submitBatch(requests: BatchRequest[]): Promise<BatchSubmission> {
      try {
        // No retry by the SDK: a request that timed out may have created the batch, and a second one
        // would be paid for and never collected. The pass tries again on a later look.
        const batch = await client.messages.batches.create(
          { requests: requests.map((r) => ({ custom_id: r.id, params: messageParams(model, r.pack) })) },
          { maxRetries: 0 },
        );
        return { ok: true, batchId: batch.id };
      } catch (err) {
        const credentials = credentialsRefused(sdk, err);
        return { ok: false, credentials, error: credentials ? CREDENTIALS_ERROR : errorText(sdk, err) };
      }
    },

    async collectBatch(batchId: string): Promise<BatchState> {
      try {
        const batch = await client.messages.batches.retrieve(batchId);
        if (batch.processing_status !== 'ended') return { state: 'running' };
        const outcomes = new Map<string, ProviderOutcome>();
        for await (const line of await client.messages.batches.results(batchId)) {
          const r = line.result;
          if (r.type === 'succeeded') outcomes.set(line.custom_id, outcomeOfMessage(r.message));
          else {
            const error = r.type === 'errored' ? `the provider answered ${r.error.error.type}` : `the batch request ${r.type}`;
            outcomes.set(line.custom_id, { status: 'failed', error, usage: noUsage(), servedBy: null });
          }
        }
        return { state: 'ended', outcomes };
      } catch (err) {
        if (credentialsRefused(sdk, err)) return { state: 'credentials', error: CREDENTIALS_ERROR };
        if (err instanceof sdk.default.NotFoundError) return { state: 'lost', error: 'the provider no longer has the batch' };
        return { state: 'unreachable', error: errorText(sdk, err) };
      }
    },
  };
}
