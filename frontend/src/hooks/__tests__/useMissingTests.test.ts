import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

vi.mock('@/services/api/browser', () => ({ browserApi: { getMissingReferences: vi.fn() } }));

import { browserApi } from '@/services/api/browser';
import { useMissingTests } from '../useMissingTests';

const mocked = vi.mocked(browserApi.getMissingReferences);

describe('useMissingTests', () => {
  beforeEach(() => vi.clearAllMocks());

  it('is the union of schedule and campaign test ids', async () => {
    mocked.mockResolvedValue({
      schedules: [{ id: 's1', name: null, status: 'active', testUuid: 'u1', testName: 'One' }],
      campaigns: [{ id: 'c1', name: 'C', missingTestUuids: ['u2', 'u1'] }],
      builds: [],
    });
    const { result } = renderHook(() => useMissingTests());
    expect(result.current.missing).toBeNull();
    await waitFor(() => expect(result.current.missing).not.toBeNull());
    expect([...result.current.missing!].sort()).toEqual(['u1', 'u2']);
  });

  it('stays null when the request fails (a 403 included)', async () => {
    mocked.mockRejectedValue(new Error('403'));
    const { result } = renderHook(() => useMissingTests());
    await waitFor(() => expect(mocked).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(result.current.missing).toBeNull();
  });
});

describe('useMissingTests without permission', () => {
  it('makes no request without tests:library:read', async () => {
    vi.resetModules();
    vi.doMock('@/hooks/useAppRole', () => ({ useHasPermission: () => false }));
    const { useMissingTests: guarded } = await import('../useMissingTests');
    mocked.mockClear();
    const { result } = renderHook(() => guarded());
    await new Promise((r) => setTimeout(r, 0));
    expect(mocked).not.toHaveBeenCalled();
    expect(result.current.missing).toBeNull();
    vi.doUnmock('@/hooks/useAppRole');
  });
});
