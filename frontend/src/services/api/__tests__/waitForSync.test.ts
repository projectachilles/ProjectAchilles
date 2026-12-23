import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { apiClient } from '@/hooks/useAuthenticatedApi';
import { cortexApi } from '../cortex';
import { sentinelOneApi } from '../sentinelone';
import { sophosApi } from '../sophos';
import { waitForSync } from '../waitForSync';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('waitForSync', () => {
  it('reads until the sync is idle, then stops', async () => {
    const getStatus = vi.fn().mockResolvedValueOnce({ inProgress: true }).mockResolvedValue({ inProgress: false });
    const onStatus = vi.fn();
    const done = waitForSync(getStatus, { intervalMs: 1000, onStatus });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await done).toEqual({ inProgress: false });
    expect(getStatus).toHaveBeenCalledTimes(2);
    expect(onStatus.mock.calls).toEqual([[{ inProgress: true }], [{ inProgress: false }]]);
  });

  it('stops without another read once cancelled', async () => {
    let cancelled = false;
    const getStatus = vi.fn().mockResolvedValue({ inProgress: true });
    const done = waitForSync(getStatus, { intervalMs: 1000, isCancelled: () => cancelled });
    await vi.advanceTimersByTimeAsync(1000);
    cancelled = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await done).toBeNull();
    expect(getStatus).toHaveBeenCalledTimes(1);
  });

  it('drops an answer that comes after the cancel', async () => {
    let cancelled = false;
    const onStatus = vi.fn();
    const getStatus = vi.fn(async () => { cancelled = true; return { inProgress: true }; });
    const done = waitForSync(getStatus, { intervalMs: 1000, isCancelled: () => cancelled, onStatus });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await done).toBeNull();
    expect(onStatus).not.toHaveBeenCalled();
  });

  it('goes on after three failed reads in a row, counted anew after a good one', async () => {
    const down = new Error('502');
    const getStatus = vi.fn().mockResolvedValue({ inProgress: false })
      .mockRejectedValueOnce(down).mockRejectedValueOnce(down).mockRejectedValueOnce(down)
      .mockResolvedValueOnce({ inProgress: true })
      .mockRejectedValueOnce(down).mockRejectedValueOnce(down).mockRejectedValueOnce(down);
    const done = waitForSync(getStatus, { intervalMs: 1000 });
    done.catch(() => {});
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await done).toEqual({ inProgress: false });
    expect(getStatus).toHaveBeenCalledTimes(8);
  });

  it('reports the fourth failure in a row', async () => {
    const getStatus = vi.fn().mockRejectedValue(new Error('502'));
    const done = waitForSync(getStatus, { intervalMs: 1000 });
    const failed = expect(done).rejects.toThrow('502');
    await vi.advanceTimersByTimeAsync(10_000);
    await failed;
    expect(getStatus).toHaveBeenCalledTimes(4);
  });

  it('gives up after maxMs with the last status', async () => {
    const getStatus = vi.fn().mockResolvedValue({ inProgress: true });
    const done = waitForSync(getStatus, { intervalMs: 1000, maxMs: 3000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await done).toEqual({ inProgress: true });
    expect(getStatus).toHaveBeenCalledTimes(3);
  });
});

it.each([['Cortex XDR', cortexApi], ['SentinelOne', sentinelOneApi], ['Sophos', sophosApi]])('%s goes on after a failed read', async (_n, api) => {
  const get = vi.spyOn(apiClient, 'get').mockRejectedValueOnce(new Error('502')).mockResolvedValue({ data: { inProgress: false } });
  const done = api.waitForSync({ intervalMs: 1000 });
  done.catch(() => {});
  await vi.advanceTimersByTimeAsync(5000);
  expect(await done).toEqual({ inProgress: false });
  get.mockRestore();
});
