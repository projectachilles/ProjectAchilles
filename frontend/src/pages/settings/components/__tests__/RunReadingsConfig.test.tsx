import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({
  getSettings: vi.fn(), saveSettings: vi.fn(), testKey: vi.fn(), deleteSettings: vi.fn(), getStatus: vi.fn(), getPreview: vi.fn(),
}));
vi.mock('@/services/api/runReadings', () => ({ runReadingsApi: api, RUN_READINGS_DEFAULT_MODEL: 'claude-opus-5-5' }));

const { RunReadingsConfig } = await import('../RunReadingsConfig');

const KEY = 'sk-test-key-0123456789abcdef0123456789';
const settings = (over: Record<string, unknown> = {}) => ({
  configured: false, env_configured: false, enabled: false, provider: 'anthropic', model: 'claude-opus-5-5',
  api_key_set: false, batch: true, daily_limit: 300, enabled_at: null, saved_section: false, review: false, ...over,
});
const status = (over: Record<string, unknown> = {}) => ({
  enabled: true, daily_limit: 300, last_pass_at: '2026-12-19T12:00:00.000Z', last_error: null,
  last_24h: { read: 12, refused: 1, failed: 2, watched: 40, in_batches: 3, input_tokens: 42000, output_tokens: 5800, cache_read_tokens: 13000, cache_write_tokens: 0 },
  ...over,
});
const enableBox = () => screen.getByLabelText('Read finished attack-test runs') as HTMLInputElement;
const keyInput = () => screen.getByLabelText('API key') as HTMLInputElement;

beforeEach(() => {
  vi.clearAllMocks();
  api.getSettings.mockResolvedValue(settings());
  api.getStatus.mockResolvedValue(status());
});

describe('RunReadingsConfig', () => {
  it('starts off, says what a reading is and is not, and cannot be switched on without a key', async () => {
    const onStatusChange = vi.fn();
    render(<RunReadingsConfig onStatusChange={onStatusChange} />);
    await screen.findByText(/The verdict by rule stays the measurement/);
    expect(screen.getByText(/shown beside the verdict in a run's detail.*marked\s+as written by a model/s)).toBeTruthy();
    expect(enableBox().checked).toBe(false);
    expect(enableBox().disabled).toBe(true);
    expect(screen.getByText('Enter an API key first.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save Settings' }) as HTMLButtonElement).disabled).toBe(true);
    expect(onStatusChange).toHaveBeenCalledWith(false);
    // Nothing is asked of the provider's status on an install with no key.
    expect(api.getStatus).not.toHaveBeenCalled();
  });

  it('saves a typed key with the switch, then forgets the key', async () => {
    api.saveSettings.mockResolvedValue({ success: true, settings: settings({ configured: true, api_key_set: true, enabled: true }) });
    const onStatusChange = vi.fn();
    render(<RunReadingsConfig onStatusChange={onStatusChange} />);
    await screen.findByLabelText('API key');
    fireEvent.change(keyInput(), { target: { value: `  ${KEY} ` } });
    fireEvent.click(enableBox());
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
    await screen.findByText(/Runs that finish from now on are read about 15 minutes after they finish/);
    expect(api.saveSettings).toHaveBeenCalledWith({ enabled: true, model: 'claude-opus-5-5', api_key: KEY, batch: true, daily_limit: 300, review: false });
    expect(keyInput().value).toBe('');
    expect(keyInput().placeholder).toBe('Leave blank to keep current');
    expect(onStatusChange).toHaveBeenLastCalledWith(true);
  });

  it('keeps the saved key when the field is left blank', async () => {
    api.getSettings.mockResolvedValue(settings({ configured: true, api_key_set: true, enabled: true, daily_limit: 50, batch: false }));
    api.saveSettings.mockResolvedValue({ success: true, settings: settings({ configured: true, api_key_set: true, enabled: false }) });
    render(<RunReadingsConfig />);
    await screen.findByText(/A key is set/);
    fireEvent.click(enableBox());
    fireEvent.click(screen.getByRole('button', { name: 'Update Settings' }));
    await screen.findByText('Saved. Readings are off: nothing is sent.');
    expect(api.saveSettings).toHaveBeenCalledWith({ enabled: false, model: 'claude-opus-5-5', api_key: undefined, batch: false, daily_limit: 50, review: false });
  });

  it('shows proposals to reviewers only when switched on, apart from the readings switch, and says a judgment changes nothing', async () => {
    api.getSettings.mockResolvedValue(settings({ configured: true, api_key_set: true }));
    api.saveSettings.mockResolvedValue({ success: true, settings: settings({ configured: true, api_key_set: true, review: true }) });
    render(<RunReadingsConfig />);
    const box = await screen.findByLabelText('Show proposals to reviewers') as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(screen.getByText(/A judgment changes no verdict and no score/)).toBeTruthy();
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Update Settings' }));
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith(
      { enabled: false, model: 'claude-opus-5-5', api_key: undefined, batch: true, daily_limit: 300, review: true },
    ));
    await waitFor(() => expect((screen.getByLabelText('Show proposals to reviewers') as HTMLInputElement).checked).toBe(true));
  });

  it('cannot show proposals without a key', async () => {
    render(<RunReadingsConfig />);
    expect((await screen.findByLabelText('Show proposals to reviewers') as HTMLInputElement).disabled).toBe(true);
  });

  it('refuses a daily limit outside 1 to 5000 before asking the server', async () => {
    api.getSettings.mockResolvedValue(settings({ configured: true, api_key_set: true }));
    render(<RunReadingsConfig />);
    const limit = await screen.findByLabelText('Most readings in 24 hours');
    fireEvent.change(limit, { target: { value: '0' } });
    expect(screen.getByText('A whole number from 1 to 5000')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Update Settings' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('tests the typed key and says no reading was asked for', async () => {
    api.testKey.mockResolvedValue({ success: true, model: 'claude-opus-5-5' });
    render(<RunReadingsConfig />);
    await screen.findByLabelText('API key');
    expect((screen.getByRole('button', { name: /Test key/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(keyInput(), { target: { value: KEY } });
    fireEvent.click(screen.getByRole('button', { name: /Test key/ }));
    await screen.findByText('The key works and the provider has claude-opus-5-5. No reading was asked for.');
    expect(api.testKey).toHaveBeenCalledWith({ api_key: KEY, model: 'claude-opus-5-5' });
    expect(api.saveSettings).not.toHaveBeenCalled();
  });

  it("shows the provider's refusal of a key, and the server's refusal of a save", async () => {
    api.testKey.mockResolvedValue({ success: false, error: 'The provider refused the API key' });
    api.saveSettings.mockRejectedValue(new Error('Run readings are shared by every organization in this deployment'));
    render(<RunReadingsConfig />);
    await screen.findByLabelText('API key');
    fireEvent.change(keyInput(), { target: { value: KEY } });
    fireEvent.click(screen.getByRole('button', { name: /Test key/ }));
    await screen.findByText('The provider refused the API key');
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
    await screen.findByText(/shared by every organization/);
  });

  it('is read-only when the environment supplies the key', async () => {
    api.getSettings.mockResolvedValue(settings({ configured: true, env_configured: true, api_key_set: true, enabled: true }));
    render(<RunReadingsConfig />);
    await screen.findByText('Set through environment variables');
    expect(enableBox().disabled).toBe(true);
    expect(keyInput().disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Update Settings' }) as HTMLButtonElement).disabled).toBe(true);
    // Nothing saved on the card: nothing to remove here.
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull();
  });

  it('offers to remove a key saved earlier that the environment has put out of use', async () => {
    api.getSettings
      .mockResolvedValueOnce(settings({ configured: true, env_configured: true, api_key_set: true, enabled: false, saved_section: true }))
      .mockResolvedValue(settings({ configured: true, env_configured: true, api_key_set: true, enabled: false, saved_section: false }));
    api.deleteSettings.mockResolvedValue(undefined);
    render(<RunReadingsConfig />);
    await screen.findByText(/It is not used while the environment variables are set/);
    fireEvent.click(screen.getByRole('button', { name: /Remove/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await screen.findByText('The key saved here was removed. Readings are still set through the environment variables.');
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull();
    expect(screen.getByText('Set through environment variables')).toBeTruthy();
  });

  it('shows the last 24 hours and the last pass error once a key is saved', async () => {
    api.getSettings.mockResolvedValue(settings({ configured: true, api_key_set: true, enabled: true }));
    api.getStatus.mockResolvedValue(status({ last_error: 'The provider refused the API key' }));
    render(<RunReadingsConfig />);
    await screen.findByText(/12 readings · 1 refused · 2 failed · 3 waiting in a batch · 40 runs watched for new evidence/);
    expect(screen.getByText(/42,000 in, 5,800 out, 13,000 read from cache · limit 300 readings/)).toBeTruthy();
    expect(screen.getByText('The provider refused the API key')).toBeTruthy();
  });

  it('shows what would be sent for the newest run, and that nothing was sent', async () => {
    api.getPreview.mockResolvedValue({
      available: true, judge: 'v1', model: 'claude-opus-5-5',
      run: { task_id: 't1', test_name: 'Encrypted tunnel C2', completed_at: '2026-12-19 11:40:05' },
      instructions: 'You read the evidence of one test run.', evidence: '<evidence id="E1" kind="test">HOST-1</evidence>', names_replaced: 4,
    });
    render(<RunReadingsConfig />);
    fireEvent.click(await screen.findByRole('button', { name: /Show what would be sent/ }));
    expect((await screen.findByTestId('reading-preview-evidence')).textContent).toBe('<evidence id="E1" kind="test">HOST-1</evidence>');
    expect(screen.getByText(/Encrypted tunnel C2 · finished .* · 4 names replaced · nothing was sent/)).toBeTruthy();
    expect(screen.getByText('You read the evidence of one test run.')).toBeTruthy();
    expect(screen.getByText(/IP addresses, and a name that appears only\s+inside free text \(an alert's description, the test's output\), are sent as they are/)).toBeTruthy();
    // The list names what the pack holds, not a summary of it.
    expect(screen.getByText(/each stage's name, description, exit code and what it reported/)).toBeTruthy();
    expect(screen.getByText(/part of the description.*up to 12 evidence items each/s)).toBeTruthy();
  });

  it('says why there is no preview', async () => {
    api.getPreview.mockResolvedValue({ available: false, reason: 'no_run' });
    render(<RunReadingsConfig />);
    fireEvent.click(await screen.findByRole('button', { name: /Show what would be sent/ }));
    await screen.findByText('No finished attack-test run yet. Run a test, then look again.');
  });

  it('removes the key only after a second click, and says the readings are kept', async () => {
    api.getSettings
      .mockResolvedValueOnce(settings({ configured: true, api_key_set: true, enabled: true, saved_section: true }))
      .mockResolvedValue(settings());
    api.deleteSettings.mockResolvedValue(undefined);
    const onStatusChange = vi.fn();
    render(<RunReadingsConfig onStatusChange={onStatusChange} />);
    fireEvent.click(await screen.findByRole('button', { name: /Remove/ }));
    expect(api.deleteSettings).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await screen.findByText('The key was removed. Readings already made are kept.');
    await waitFor(() => expect(onStatusChange).toHaveBeenLastCalledWith(false));
    expect(enableBox().checked).toBe(false);
  });
});
