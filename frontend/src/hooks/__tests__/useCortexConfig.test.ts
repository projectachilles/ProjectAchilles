import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const caps = vi.hoisted(() => ({ cortex: true, loaded: true }));
const getSettings = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useCapabilities', () => ({ useCapabilities: () => ({ ...caps }) }));
vi.mock('@/services/api/cortex', () => ({ cortexApi: { getSettings } }));

import { useCortexConfig } from '../useCortexConfig';

beforeEach(() => {
  Object.assign(caps, { cortex: true, loaded: true });
  getSettings.mockReset().mockResolvedValue({ configured: true });
});

describe('useCortexConfig', () => {
  it('reports a configured integration', async () => {
    const { result } = renderHook(() => useCortexConfig());
    expect(result.current).toEqual({ configured: false, loading: true });
    await waitFor(() => expect(result.current).toEqual({ configured: true, loading: false }));
  });

  it('requests nothing without the capability (serverless)', () => {
    caps.cortex = false;
    const { result } = renderHook(() => useCortexConfig());
    expect(result.current).toEqual({ configured: false, loading: false });
    expect(getSettings).not.toHaveBeenCalled();
  });

  it('is loading until the capabilities are known, then asks', async () => {
    Object.assign(caps, { cortex: false, loaded: false });
    const { result, rerender } = renderHook(() => useCortexConfig());
    expect(result.current.loading).toBe(true);
    expect(getSettings).not.toHaveBeenCalled();
    Object.assign(caps, { cortex: true, loaded: true });
    rerender();
    await waitFor(() => expect(result.current).toEqual({ configured: true, loading: false }));
  });

  it('a failed read counts as not configured', async () => {
    getSettings.mockRejectedValue(new Error('502'));
    const { result } = renderHook(() => useCortexConfig());
    await waitFor(() => expect(result.current).toEqual({ configured: false, loading: false }));
  });
});
