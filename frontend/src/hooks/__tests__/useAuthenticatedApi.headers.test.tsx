import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderToString } from 'react-dom/server';
import { render } from '@testing-library/react';
import { StrictMode, useEffect } from 'react';
import { apiClient, useAuthenticatedApi } from '../useAuthenticatedApi';
import * as auth from '@/lib/auth';

vi.mock('@/lib/auth', () => ({
  useAuthHeaders: () => async () => ({ Authorization: 'Bearer t', 'X-Extra': '1' }),
}));

const originalAdapter = apiClient.defaults.adapter;

describe('apiClient auth headers', () => {
  afterEach(() => { apiClient.defaults.adapter = originalAdapter; });

  it("a child's first effect already sends every header the seam returns", async () => {
    const seen: Record<string, unknown> = {};
    apiClient.defaults.adapter = async (config) => {
      Object.assign(seen, { authorization: config.headers.get('Authorization'), extra: config.headers.get('X-Extra') });
      return { data: {}, status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, config };
    };
    const Child = () => { useEffect(() => { void apiClient.get('/x'); }, []); return null; };
    const Parent = () => { useAuthenticatedApi(); return <Child />; };
    render(<Parent />);
    await vi.waitFor(() => expect(seen).toEqual({ authorization: 'Bearer t', extra: '1' }));
  });
  it('registers the getter during render, before any effect has run', async () => {
    const seen: Record<string, unknown> = {};
    apiClient.defaults.adapter = async (config) => {
      Object.assign(seen, { authorization: config.headers.get('Authorization'), extra: config.headers.get('X-Extra') });
      return { data: {}, status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, config };
    };
    const Parent = () => { useAuthenticatedApi(); return null; };
    // renderToString runs render and no effects, so only a render-time registration passes.
    renderToString(<Parent />);
    await apiClient.get('/x');
    expect(seen).toEqual({ authorization: 'Bearer t', extra: '1' });
  });
  it('still sends the headers after React StrictMode has remounted the effect', async () => {
    const seen: Record<string, unknown>[] = [];
    apiClient.defaults.adapter = async (config) => {
      seen.push({ Authorization: config.headers.get('Authorization'), 'X-Extra': config.headers.get('X-Extra') });
      return { data: {}, status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, config };
    };
    function Probe() { useAuthenticatedApi(); return null; }
    render(<StrictMode><Probe /></StrictMode>);
    await apiClient.get('/x');
    expect(seen[0]).toMatchObject({ Authorization: 'Bearer t', 'X-Extra': '1' });
  });
  it('sends no auth headers once the component that registered them has unmounted', async () => {
    const seen: Record<string, unknown>[] = [];
    apiClient.defaults.adapter = async (config) => {
      seen.push({ Authorization: config.headers.get('Authorization'), 'X-Extra': config.headers.get('X-Extra') });
      return { data: {}, status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, config };
    };
    function Probe() { useAuthenticatedApi(); return null; }
    const { unmount } = render(<Probe />);
    await apiClient.get('/x');
    unmount();
    await apiClient.get('/x');
    expect(seen).toEqual([
      { Authorization: 'Bearer t', 'X-Extra': '1' },
      { Authorization: undefined, 'X-Extra': undefined },
    ]);
  });
  it("sends the new getter's headers after a re-render hands over a new getter", async () => {
    const seen: unknown[] = [];
    apiClient.defaults.adapter = async (config) => {
      seen.push(config.headers.get('Authorization'));
      return { data: {}, status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, config };
    };
    const first = async () => ({ Authorization: 'Bearer first' });
    const second = async () => ({ Authorization: 'Bearer second' });
    const spy = vi.spyOn(auth, 'useAuthHeaders').mockReturnValue(first);
    try {
      function Probe({ n }: { n: number }) { useAuthenticatedApi(); return <p>{n}</p>; }
      const { rerender, unmount } = render(<Probe n={1} />);
      await apiClient.get('/x');
      spy.mockReturnValue(second);
      rerender(<Probe n={2} />);
      await apiClient.get('/x');
      unmount();
      expect(seen).toEqual(['Bearer first', 'Bearer second']);
    } finally {
      spy.mockRestore();
    }
  });
});
