import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderToString } from 'react-dom/server';
import { render } from '@testing-library/react';
import { StrictMode, useEffect } from 'react';
import { apiClient, useAuthenticatedApi } from '../useAuthenticatedApi';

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
});
