import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

const getProposalsSummary = vi.fn();
const env = vi.hoisted(() => ({ served: true, allowed: true, asked: [] as string[][] }));
vi.mock('@/services/api/runReadings', () => ({ runReadingsApi: { getProposalsSummary: (...args: unknown[]) => getProposalsSummary(...args) } }));
vi.mock('@/hooks/useCapabilities', () => ({ useCapabilities: () => ({ runReadings: env.served }) }));
vi.mock('@/hooks/useAppRole', () => ({
  useHasPermission: (...permissions: string[]) => { env.asked.push(permissions); return env.allowed; },
}));

const { useProposalsSummary } = await import('../useProposalsSummary');

const COUNTS = { waiting: { accepted: 2, dropped: 1 }, reviewed: { right: 0, wrong: 0 }, toward_more: { right: 0, wrong: 0 } };

beforeEach(() => {
  getProposalsSummary.mockReset();
  getProposalsSummary.mockResolvedValue({ review: true, counts: COUNTS });
  env.served = true;
  env.allowed = true;
  env.asked = [];
});

describe('useProposalsSummary', () => {
  it('shows the tab with its counts when the install shows proposals', async () => {
    const { result } = renderHook(() => useProposalsSummary());
    expect(result.current.shown).toBe(false);
    await waitFor(() => expect(result.current.shown).toBe(true));
    expect(result.current.counts).toEqual(COUNTS);
    expect(env.asked[0]).toEqual(['analytics:proposals:read']);
  });

  it('shows nothing when the install does not show proposals', async () => {
    getProposalsSummary.mockResolvedValue({ review: false, counts: null });
    const { result } = renderHook(() => useProposalsSummary());
    await waitFor(() => expect(getProposalsSummary).toHaveBeenCalled());
    expect(result.current).toMatchObject({ shown: false, counts: null });
  });

  it('makes no request on a server without readings, or for a user who may not read proposals', () => {
    env.served = false;
    expect(renderHook(() => useProposalsSummary()).result.current.shown).toBe(false);
    env.served = true;
    env.allowed = false;
    expect(renderHook(() => useProposalsSummary()).result.current.shown).toBe(false);
    expect(getProposalsSummary).not.toHaveBeenCalled();
  });

  it('reads a failed request as no tab', async () => {
    getProposalsSummary.mockRejectedValue(new Error('down'));
    const { result } = renderHook(() => useProposalsSummary());
    await waitFor(() => expect(getProposalsSummary).toHaveBeenCalled());
    expect(result.current.shown).toBe(false);
  });

  it('keeps the tab and its counts when a later request fails', async () => {
    const { result } = renderHook(() => useProposalsSummary());
    await waitFor(() => expect(result.current.shown).toBe(true));
    getProposalsSummary.mockRejectedValue(new Error('down'));
    act(() => result.current.reload());
    await waitFor(() => expect(getProposalsSummary).toHaveBeenCalledTimes(2));
    expect(result.current).toMatchObject({ shown: true, counts: COUNTS });
  });

  it('reads the counts again when asked', async () => {
    const { result } = renderHook(() => useProposalsSummary());
    await waitFor(() => expect(result.current.shown).toBe(true));
    getProposalsSummary.mockResolvedValue({ review: true, counts: { ...COUNTS, waiting: { accepted: 1, dropped: 1 } } });
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.counts?.waiting.accepted).toBe(1));
    expect(getProposalsSummary).toHaveBeenCalledTimes(2);
  });

  it('shows the tab for an override on record, also when the install no longer shows proposals', async () => {
    getProposalsSummary.mockResolvedValue({ review: false, counts: null, confirming: false, overrides: 2 });
    const { result } = renderHook(() => useProposalsSummary());
    await waitFor(() => expect(result.current.shown).toBe(true));
    expect(result.current).toMatchObject({ review: false, counts: null, confirming: false, overrides: 2 });
  });

  it('passes on whether the server lets a person confirm', async () => {
    getProposalsSummary.mockResolvedValue({ review: true, counts: COUNTS, confirming: true, overrides: 0 });
    const { result } = renderHook(() => useProposalsSummary());
    await waitFor(() => expect(result.current.shown).toBe(true));
    expect(result.current).toMatchObject({ review: true, confirming: true, overrides: 0 });
  });

  it('reads an answer that says nothing about confirming as a server that confirms nothing', async () => {
    const { result } = renderHook(() => useProposalsSummary());
    await waitFor(() => expect(result.current.shown).toBe(true));
    expect(result.current).toMatchObject({ review: true, confirming: false, overrides: 0 });
  });
});
