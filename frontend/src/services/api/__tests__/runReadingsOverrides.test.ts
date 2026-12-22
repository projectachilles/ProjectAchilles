import { describe, it, expect, vi, beforeEach } from 'vitest';

// The client's side of the confirmed overrides: what it reads from an answer
// that says nothing (an older server, or confirming switched off), and what
// it sends.

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/hooks/useAuthenticatedApi', () => ({ apiClient: api }));

const { runReadingsApi } = await import('../runReadings');

const BASE = '/integrations/run-readings';

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
});

describe('the proposals summary', () => {
  it('reads an answer with no word about confirming as a server that confirms nothing', async () => {
    api.get.mockResolvedValue({ data: { review: true, counts: null } });
    expect(await runReadingsApi.getProposalsSummary()).toEqual({ review: true, counts: null, confirming: false, counted: false, overrides: 0 });
  });

  it('reads what the server says, and nothing that is not a plain true or a number', async () => {
    api.get.mockResolvedValue({ data: { review: false, counts: null, confirming: true, counted: true, overrides: 3 } });
    expect(await runReadingsApi.getProposalsSummary()).toEqual({ review: false, counts: null, confirming: true, counted: true, overrides: 3 });
    api.get.mockResolvedValue({ data: { review: true, counts: null, confirming: 'yes', counted: 1, overrides: '3' } });
    expect(await runReadingsApi.getProposalsSummary()).toMatchObject({ confirming: false, counted: false, overrides: 0 });
  });
});

describe('one proposal', () => {
  it('carries the server\'s hint about confirming, and has none when the server sent none', async () => {
    api.get.mockResolvedValue({ data: { data: { reading_id: 7 }, confirm: { ok: true, from: 'detected', to: 'prevented' } } });
    expect(await runReadingsApi.getProposal(7)).toEqual({ reading_id: 7, confirm: { ok: true, from: 'detected', to: 'prevented' } });
    api.get.mockResolvedValue({ data: { data: { reading_id: 7 } } });
    expect(await runReadingsApi.getProposal(7)).toEqual({ reading_id: 7 });
  });
});

describe('confirming and revoking', () => {
  it('sends the reason and nothing else', async () => {
    api.post.mockResolvedValue({ data: { data: { id: 3 } } });
    expect(await runReadingsApi.confirmProposal(7, 'The indicator is set to block.')).toEqual({ id: 3 });
    expect(api.post).toHaveBeenLastCalledWith(`${BASE}/proposals/7/confirm`, { reason: 'The indicator is set to block.' });
    await runReadingsApi.revokeOverride(3, 'It was another process.');
    expect(api.post).toHaveBeenLastCalledWith(`${BASE}/overrides/3/revoke`, { reason: 'It was another process.' });
  });

  it('lists and reads overrides', async () => {
    api.get.mockResolvedValue({ data: { data: [{ id: 3 }], total: 1 } });
    expect(await runReadingsApi.listOverrides({ state: 'active', limit: 25, offset: 0 })).toEqual({ overrides: [{ id: 3 }], total: 1 });
    expect(api.get).toHaveBeenLastCalledWith(`${BASE}/overrides`, { params: { state: 'active', limit: 25, offset: 0 } });
    api.get.mockResolvedValue({ data: {} });
    expect(await runReadingsApi.listOverrides({ state: 'all', limit: 25, offset: 0 })).toEqual({ overrides: [], total: 0 });
    api.get.mockResolvedValue({ data: { data: { id: 3 } } });
    expect(await runReadingsApi.getOverride(3)).toEqual({ id: 3 });
    expect(api.get).toHaveBeenLastCalledWith(`${BASE}/overrides/3`);
  });
});
