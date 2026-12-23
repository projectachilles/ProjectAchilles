import { describe, it, expect, vi, beforeEach } from 'vitest';

const client = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock('@/hooks/useAuthenticatedApi', () => ({ apiClient: client }));

const { cortexApi } = await import('../cortex');
const BASE = '/integrations/cortex';

beforeEach(() => { vi.resetAllMocks(); });

describe('cortexApi', () => {
  it('returns the settings, and does not hide a failed read', async () => {
    client.get.mockResolvedValueOnce({ data: { configured: true } });
    expect(await cortexApi.getSettings()).toEqual({ configured: true });
    client.get.mockRejectedValueOnce(new Error('502'));
    await expect(cortexApi.getSettings()).rejects.toThrow('502');
  });

  it('save, test, delete and sync status answer without an envelope', async () => {
    client.post.mockResolvedValue({ data: { success: true } });
    client.delete.mockResolvedValue({ data: { success: true } });
    client.get.mockResolvedValue({ data: { inProgress: false } });
    expect(await cortexApi.saveSettings({ label: '' })).toEqual({ success: true });
    expect(client.post).toHaveBeenLastCalledWith(BASE, { label: '' });
    expect(await cortexApi.testConnection({ api_key_id: '7' })).toEqual({ success: true });
    expect(client.post).toHaveBeenLastCalledWith(`${BASE}/test`, { api_key_id: '7' });
    expect(await cortexApi.deleteSettings()).toEqual({ success: true });
    expect(await cortexApi.getSyncStatus()).toEqual({ inProgress: false });
    expect(client.get).toHaveBeenLastCalledWith(`${BASE}/sync/status`);
  });

  it('sync says whether to reset, and unwraps the answer', async () => {
    client.post.mockResolvedValue({ data: { success: true, data: { started: true, inProgress: true } } });
    expect(await cortexApi.triggerSync()).toEqual({ started: true, inProgress: true });
    expect(client.post).toHaveBeenLastCalledWith(`${BASE}/sync`, { reset: false });
    await cortexApi.triggerSync(true);
    expect(client.post).toHaveBeenLastCalledWith(`${BASE}/sync`, { reset: true });
  });

  it('auto-resolve unwraps status, mode and receipts', async () => {
    client.get.mockResolvedValue({ data: { success: true, data: { mode: 'disabled' } } });
    client.put.mockResolvedValue({ data: { success: true, data: { mode: 'dry_run' } } });
    expect(await cortexApi.getAutoResolveStatus()).toEqual({ mode: 'disabled' });
    expect(await cortexApi.setAutoResolveMode('dry_run')).toEqual({ mode: 'dry_run' });
    expect(client.put).toHaveBeenCalledWith(`${BASE}/auto-resolve/mode`, { mode: 'dry_run' });
    client.get.mockResolvedValue({ data: { success: true, data: { items: [], total: 0 } } });
    expect(await cortexApi.getAutoResolveReceipts(10, 20)).toEqual({ items: [], total: 0 });
    expect(client.get).toHaveBeenLastCalledWith(`${BASE}/auto-resolve/receipts`, { params: { limit: 10, offset: 20 } });
  });
});
