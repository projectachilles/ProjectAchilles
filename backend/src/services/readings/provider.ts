// Run readings: what the pass needs from a model provider, and nothing more.
// The pass never names a provider's SDK; `providerFor` picks the implementation.

import type { RunReadingsSettings } from './config.js';
import type { EvidencePack } from './types.js';

export interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number }

export const noUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

/**
 * What one request came back as. `answered` is text still to be parsed and
 * checked; `credentials` means the key or its permissions were refused, which
 * every other request would meet too, so the pass stops on it.
 */
export type ProviderOutcome =
  | { status: 'answered'; text: string; usage: Usage; servedBy: string | null }
  | { status: 'refused'; category: string | null; usage: Usage; servedBy: string | null }
  | { status: 'failed'; error: string; usage: Usage; servedBy: string | null }
  | { status: 'credentials'; error: string };

export interface BatchRequest { id: string; pack: EvidencePack }

export type BatchSubmission =
  | { ok: true; batchId: string }
  | { ok: false; credentials: boolean; error: string };

export type BatchState =
  /** Still being worked on. */
  | { state: 'running' }
  | { state: 'ended'; outcomes: Map<string, ProviderOutcome> }
  /** The provider no longer has it: its requests count as failed. */
  | { state: 'lost'; error: string }
  /** Could not be asked: try again on the next pass. */
  | { state: 'unreachable'; error: string }
  | { state: 'credentials'; error: string };

export interface ReadingProvider {
  /** Proves the key and the model without asking for a reading. Costs nothing. */
  check(): Promise<{ ok: true; model: string } | { ok: false; error: string }>;
  read(pack: EvidencePack): Promise<ProviderOutcome>;
  submitBatch(requests: BatchRequest[]): Promise<BatchSubmission>;
  collectBatch(batchId: string): Promise<BatchState>;
}

export type ProviderFactory = (settings: Pick<RunReadingsSettings, 'provider' | 'model' | 'api_key'>) => Promise<ReadingProvider>;

/** The provider for these settings. The SDK is loaded here, on first use, and nowhere else. */
export const providerFor: ProviderFactory = async (settings) => {
  const { createAnthropicProvider } = await import('./anthropicProvider.js');
  return createAnthropicProvider(settings.api_key, settings.model);
};
