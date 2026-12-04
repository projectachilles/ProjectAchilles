import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { LibrarySourceStatus, TestMetadata } from '@/types/test';

// The page gets its data through the real browserApi; only the HTTP client is
// faked, so these tests see what the backend's answers carry (`sources` beside
// `syncStatus`), not what a browserApi mock returns.

const mk = (uuid: string, source: TestMetadata['source']): TestMetadata => ({
  uuid,
  name: `test ${uuid}`,
  techniques: [],
  isMultiStage: false,
  stages: [],
  category: 'intel-driven',
  source,
});

const SYNC_STATUS = {
  status: 'synced',
  branch: 'main',
  commitHash: 'abcdef1234567',
  lastSyncTime: new Date().toISOString(),
};

function source(over: Partial<LibrarySourceStatus>): LibrarySourceStatus {
  return {
    kind: 'main', provenance: 'upstream', url: 'https://github.com/example/f0_library.git', branch: 'main',
    commitHash: 'abcdef1234567', lastSyncTime: new Date().toISOString(), status: 'synced', error: null, testCount: 2,
    ...over,
  };
}

const OWN_ERROR = source({
  kind: 'own', provenance: 'own', url: 'https://git.example.com/acme/tests.git', branch: 'release',
  commitHash: '1234567abcdef', status: 'error', error: 'The test repository rejected the credentials', testCount: 1,
});

const http = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  granted: new Set<string>(),
}));

vi.mock('@/hooks/useAuthenticatedApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useAuthenticatedApi')>()),
  apiClient: { get: http.get, post: http.post },
}));
vi.mock('@/hooks/useCapabilities', () => ({ useCapabilities: () => ({ testVersions: false, build: false }) }));
vi.mock('@/services/api/analytics', () => ({
  analyticsApi: { getExecutedTestUuids: vi.fn(async () => []), getTestResults: vi.fn(async () => []) },
}));
vi.mock('@/hooks/useTestPreferences', () => ({
  useTestPreferences: () => ({ favorites: new Set<string>(), recentTests: [], isFavorite: () => false, toggleFavorite: vi.fn() }),
}));
vi.mock('@/hooks/useAppRole', () => ({ useHasPermission: (p: string) => http.granted.has(p) }));
vi.mock('@/hooks/useAnalyticsAuth', () => ({ useAnalyticsAuth: () => ({ configured: false }) }));
vi.mock('@/hooks/useMediaQuery', () => ({ useIsDesktop: () => true }));
vi.mock('@/components/browser/execution', () => ({ ExecutionDrawer: () => null }));

import { BuildQueueProvider } from '@/hooks/useBuildQueue';
import TestsPage from '../TestsPage';

function answerGets(sources: LibrarySourceStatus[] | undefined): void {
  http.get.mockImplementation(async (url: string) => {
    if (url === '/browser/tests') {
      return { data: { success: true, count: 3, tests: [mk('a', 'upstream'), mk('b', 'upstream'), mk('c', 'own')] } };
    }
    if (url === '/browser/tests/sync/status') return { data: { success: true, syncStatus: SYNC_STATUS, sources } };
    if (url === '/tests/builds') return { data: { success: true, data: [] } };
    throw new Error(`unexpected GET ${url}`);
  });
}

function renderPage(path = '/') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <BuildQueueProvider>
        <TestsPage />
      </BuildQueueProvider>
    </MemoryRouter>,
  );
}

describe('TestsPage: every library source from the backend answer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    http.granted.clear();
  });

  it('the sync status answer\'s sources reach the chip: an own repository in error shows', async () => {
    answerGets([OWN_ERROR, source({})]);
    renderPage();
    const chip = await screen.findByTestId('sync-chip-state');
    expect(chip.getAttribute('data-state')).toBe('error');
    expect(chip.textContent).toContain('Your library: error');
    expect(chip.getAttribute('title')).toBe('Your library: release (1234567) · error\nf0_library: main (abcdef1) · synced');
  });

  it('reads ?source=own from the address: lists the own tests, and names each source', async () => {
    answerGets([OWN_ERROR, source({})]);
    renderPage('/?source=own');
    expect(await screen.findByRole('button', { name: 'test c' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'test a' })).toBeNull();
    expect(screen.getByText('Source')).toBeTruthy();
    // The facet labels come from the sources: the main library by its repository name.
    await waitFor(() => expect(screen.getByText('f0_library')).toBeTruthy());
    const own = screen.getByText('Your library').closest('button')!;
    expect(own.className).toContain('bg-accent-dim');
  });

  it('after a Sync with a failed repository, the sync answer\'s sources show the failure', async () => {
    http.granted.add('tests:sync:execute');
    answerGets([source({ kind: 'own', provenance: 'own', url: 'https://git.example.com/acme/tests.git' }), source({})]);
    http.post.mockImplementation(async (url: string) => {
      if (url === '/browser/tests/sync') {
        return {
          data: {
            success: true, message: 'Sync completed with errors', testCount: 3,
            syncStatus: SYNC_STATUS, sources: [OWN_ERROR, source({})],
          },
        };
      }
      throw new Error(`unexpected POST ${url}`);
    });
    renderPage();
    const chip = await screen.findByTestId('sync-chip-state');
    expect(chip.getAttribute('data-state')).toBe('synced');
    fireEvent.click(screen.getByRole('button', { name: 'Sync' }));
    await waitFor(() => expect(screen.getByTestId('sync-chip-state').getAttribute('data-state')).toBe('error'));
    expect(screen.getByTestId('sync-chip-state').textContent).toContain('Your library: error');
  });

  it('an older backend that sends no sources still shows the main library line', async () => {
    answerGets(undefined);
    renderPage();
    expect(await screen.findByText('main')).toBeTruthy();
    expect(screen.getByText('(abcdef1)')).toBeTruthy();
    expect(screen.queryByTestId('sync-chip-state')).toBeNull();
  });
});
