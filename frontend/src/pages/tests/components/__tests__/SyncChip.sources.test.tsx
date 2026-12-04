import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SyncChip } from '../SyncChip';
import type { LibrarySourceStatus } from '@/types/test';

function src(over: Partial<LibrarySourceStatus>): LibrarySourceStatus {
  return {
    kind: 'main', provenance: 'upstream', url: 'https://github.com/acme/f0_library.git', branch: 'main',
    commitHash: 'abcdef1234567', lastSyncTime: null, status: 'synced', error: null, testCount: 10, ...over,
  };
}
const folder = src({ kind: 'folder', provenance: 'custom', url: null, branch: null, commitHash: null });
const own = src({ kind: 'own', provenance: 'own', url: 'https://git.example.com/org/tests.git', branch: 'prod', commitHash: '1234567890abc' });
const main = src({});

function renderChip(sources?: LibrarySourceStatus[]) {
  return render(<SyncChip branch="main" commit="abcdef1234567" canSync onSync={vi.fn()} sources={sources} />);
}

describe('SyncChip with several sources', () => {
  it('worst state wins', () => {
    renderChip([folder, own, src({ status: 'error' })]);
    expect(screen.getByTestId('sync-chip-state').getAttribute('data-state')).toBe('error');
  });

  it('names the source behind a state that is not synced', () => {
    renderChip([folder, { ...own, status: 'error' }, main]);
    expect(screen.getByTestId('sync-chip-state').textContent).toContain('· Your library: error');
  });

  it('syncing beats never synced and synced', () => {
    renderChip([folder, src({ status: 'never_synced' }), own, src({ status: 'syncing' })]);
    expect(screen.getByTestId('sync-chip-state').getAttribute('data-state')).toBe('syncing');
  });

  it('tooltip names every source', () => {
    renderChip([folder, own, main]);
    const title = screen.getByTestId('sync-chip-state').getAttribute('title')!;
    expect(title.split('\n')).toEqual([
      'Local folder · synced',
      'Your library: prod (1234567) · synced',
      'f0_library: main (abcdef1) · synced',
    ]);
  });

  it('single source looks as before', () => {
    const { container: a } = renderChip([main]);
    const { container: b } = renderChip(undefined);
    expect(a.innerHTML).toBe(b.innerHTML);
    expect(screen.queryAllByTestId('sync-chip-state')).toHaveLength(0);
  });
});
