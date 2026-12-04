import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

vi.mock('@/services/api/browser', () => ({
  browserApi: { getLibraryReport: vi.fn(), getMissingReferences: vi.fn() },
}));

import { browserApi } from '@/services/api/browser';
import type { LibraryReport, MissingReport } from '@/types/test';
import { TestLibraryPanel } from '../TestLibraryPanel';

const report = vi.mocked(browserApi.getLibraryReport);
const missing = vi.mocked(browserApi.getMissingReferences);

const src = (over: Partial<LibraryReport['sources'][number]>): LibraryReport['sources'][number] => ({
  kind: 'own', provenance: 'custom', url: 'https://example.com/org/mine.git', branch: 'main',
  commitHash: 'abcdef1234567', lastSyncTime: new Date().toISOString(), status: 'synced', error: null,
  testCount: 3, kitVersion: 1, kitOutdated: false, layout: [], ...over,
});

const base = (over: Partial<LibraryReport> = {}): LibraryReport => ({
  minKitVersion: 2,
  sources: [src({}), src({ kind: 'main', provenance: 'upstream', url: 'https://github.com/org/f0_library.git', commitHash: '1234567890' })],
  overrides: [], problems: [], mainIsOwn: false, ...over,
});

const empty: MissingReport = { schedules: [], campaigns: [], builds: [] };

function renderPanel() {
  return render(<MemoryRouter><TestLibraryPanel /></MemoryRouter>);
}

describe('TestLibraryPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    missing.mockResolvedValue(empty);
  });

  it('renders sources in precedence order', async () => {
    report.mockResolvedValue(base());
    renderPanel();
    const items = await screen.findAllByRole('listitem');
    const sources = within(screen.getByRole('heading', { name: 'Sources' }).closest('section')!).getAllByRole('listitem');
    expect(items.length).toBeGreaterThan(1);
    expect(sources[0]).toHaveTextContent('Your library');
    expect(sources[0]).toHaveTextContent('abcdef1');
    expect(sources[0]).not.toHaveTextContent('abcdef12');
    expect(sources[1]).toHaveTextContent('f0_library');
  });

  it('names the own repository after its label', async () => {
    report.mockResolvedValue(base({ sources: [src({ url: 'https://git.example.com/example-org/achilles-tests.git' })] }));
    renderPanel();
    const sources = within((await screen.findByRole('heading', { name: 'Sources' })).closest('section')!).getAllByRole('listitem');
    expect(sources[0]).toHaveTextContent('Your library');
    expect(within(sources[0]).getByText('achilles-tests')).toBeInTheDocument();
  });

  describe('the local folder', () => {
    const folder = (over: Partial<LibraryReport['sources'][number]>) =>
      src({ kind: 'folder', provenance: 'custom', url: null, branch: null, commitHash: null, testCount: 0, ...over });
    const listed = async () =>
      within((await screen.findByRole('heading', { name: 'Sources' })).closest('section')!).getAllByRole('listitem')
        .map((li) => li.textContent ?? '');

    it('is left out when it is empty and has no finding', async () => {
      report.mockResolvedValue(base({ sources: [folder({}), src({})] }));
      renderPanel();
      const items = await listed();
      expect(items).toHaveLength(1);
      expect(items[0]).toContain('Your library');
      expect(screen.queryByText('Local folder')).toBeNull();
    });

    it('is listed when it holds tests', async () => {
      report.mockResolvedValue(base({ sources: [folder({ testCount: 1 }), src({})] }));
      renderPanel();
      expect((await listed())[0]).toContain('Local folder');
    });

    it('is listed when it has a layout finding, even with no tests', async () => {
      report.mockResolvedValue(base({ sources: [folder({ layout: [{ code: 'near_category_name', path: 'Intel_Driven' }] }), src({})] }));
      renderPanel();
      expect((await listed())[0]).toContain('Local folder');
    });
  });

  it('shows the kit warning', async () => {
    report.mockResolvedValue(base({ sources: [src({ kitVersion: 1, kitOutdated: true })] }));
    renderPanel();
    expect(await screen.findByText("This library's kit is older than this console expects (kit 1, needs 2)")).toBeInTheDocument();
  });

  it('words a missing KIT_VERSION file', async () => {
    report.mockResolvedValue(base({ sources: [src({ kitVersion: null, kitOutdated: true })] }));
    renderPanel();
    expect(await screen.findByText('This library has no KIT_VERSION file (needs kit 2).')).toBeInTheDocument();
  });

  it('shows compiler output only when present', async () => {
    report.mockResolvedValue(base({
      problems: [
        { uuid: 'u1', name: 'With', source: 'custom', warnings: [], buildFailure: { failedAt: new Date().toISOString(), message: 'undefined: foo' } },
        { uuid: 'u2', name: 'Without', source: 'custom', warnings: [], buildFailure: { failedAt: new Date().toISOString() } },
      ],
    }));
    const { container } = renderPanel();
    await screen.findByText('With');
    const pres = container.querySelectorAll('pre');
    expect(pres).toHaveLength(1);
    expect(pres[0]).toHaveTextContent('undefined: foo');
    expect(screen.getAllByText(/The last build failed/)).toHaveLength(2);
  });

  it('empty problems shows "No problems"', async () => {
    report.mockResolvedValue(base());
    renderPanel();
    const section = (await screen.findByRole('heading', { name: 'Problems' })).closest('section')!;
    expect(within(section).getByText('No problems')).toBeInTheDocument();
  });

  it('links each problem to the wiki anchor', async () => {
    report.mockResolvedValue(base({
      sources: [src({ layout: [{ code: 'near_category_name', path: 'Intel_Driven' }] })],
      problems: [{ uuid: 'u1', name: 'T', source: 'custom', warnings: ['no_main_go', 'no_score'], buildFailure: null }],
    }));
    renderPanel();
    for (const code of ['no_main_go', 'no_score', 'near_category_name']) {
      const link = await screen.findByRole('link', { name: code });
      expect(link).toHaveAttribute('href', `https://docs.projectachilles.io/docs/user-guide/test-browser/library-problems#${code}`);
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    }
  });

  it('lists what is not in the library with links', async () => {
    report.mockResolvedValue(base());
    missing.mockResolvedValue({
      schedules: [{ id: 's1', name: 'Nightly', status: 'active', testUuid: 'u1', testName: 'Gone' }],
      campaigns: [{ id: 'c1', name: 'Q4', missingTestUuids: ['u1'] }],
      builds: ['b-uuid'],
    });
    renderPanel();
    expect(await screen.findByRole('link', { name: /Schedule Nightly/ })).toHaveAttribute('href', '/tasks/schedules');
    expect(screen.getByRole('link', { name: /Campaign Q4/ })).toHaveAttribute('href', '/tasks/campaigns');
    expect(screen.getByText('b-uuid')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /b-uuid/ })).toBeNull();
    expect(screen.getByText('Build folders left from tests no source has.')).toBeInTheDocument();
  });

  it('holds the report in a keyboard-scrollable region', async () => {
    report.mockResolvedValue(base());
    renderPanel();
    const region = await screen.findByRole('region', { name: 'Test library report' });
    expect(region).toHaveAttribute('tabindex', '0');
    expect(region).toHaveClass('overflow-y-auto');
    expect(within(region).getByRole('heading', { name: 'Sources' })).toBeInTheDocument();
  });

  it('says so when nothing is missing', async () => {
    report.mockResolvedValue(base());
    renderPanel();
    expect(await screen.findByText('Every schedule and campaign uses a test the library has.')).toBeInTheDocument();
  });

  it('renders nothing when the route answers 404', async () => {
    report.mockRejectedValue({ response: { status: 404 } });
    const { container } = renderPanel();
    await waitFor(() => expect(report).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(container).toBeEmptyDOMElement();
  });

  it('shows one error line on another failure', async () => {
    report.mockRejectedValue({ response: { status: 500 } });
    renderPanel();
    expect(await screen.findByText('Could not load the library report.')).toBeInTheDocument();
  });

  describe('card tone', () => {
    const own = src({ kind: 'own', provenance: 'own', url: 'https://git.example.com/org/mine.git' });
    const folder = src({ kind: 'folder', provenance: 'custom', url: null, branch: null, commitHash: null });
    const main = src({ kind: 'main', provenance: 'upstream', url: 'https://github.com/org/f0_library.git' });

    it('warnings about the main library alone leave the card OK, and are still listed', async () => {
      report.mockResolvedValue(base({
        sources: [own, { ...main, kitOutdated: true, kitVersion: null, layout: [{ code: 'near_uuid_name', path: 'abc' }] }],
        problems: [{ uuid: 'u1', name: 'Upstream test', source: 'upstream', warnings: ['no_overview'], buildFailure: null }],
      }));
      renderPanel();
      const badge = await screen.findByText('OK');
      expect(badge.className).toContain('text-accent');
      expect(screen.queryByText('Needs attention')).toBeNull();
      expect(screen.getByRole('link', { name: 'no_overview' })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'near_uuid_name' })).toBeInTheDocument();
    });

    it('with the organization\'s repository as the main library, its problems ask for attention', async () => {
      report.mockResolvedValue(base({
        mainIsOwn: true,
        sources: [{ ...main, url: 'https://git.example.com/example-org/achilles-tests.git' }],
        problems: [{ uuid: 'u1', name: 'Our test', source: 'upstream', warnings: ['no_score'], buildFailure: null }],
      }));
      renderPanel();
      expect((await screen.findByText('Needs attention')).className).toContain('text-warning');
      expect(screen.queryByText('OK')).toBeNull();
    });

    it('with the organization\'s repository as the main library, an outdated kit asks for attention', async () => {
      report.mockResolvedValue(base({ mainIsOwn: true, sources: [{ ...main, kitOutdated: true, kitVersion: null }] }));
      renderPanel();
      expect((await screen.findByText('Needs attention')).className).toContain('text-warning');
    });

    it('a problem in the own repository asks for attention, not an error', async () => {
      report.mockResolvedValue(base({
        sources: [own, main],
        problems: [{ uuid: 'u1', name: 'Own test', source: 'own', warnings: ['no_score'], buildFailure: null }],
      }));
      renderPanel();
      const badge = await screen.findByText('Needs attention');
      expect(badge.className).toContain('text-warning');
      expect(badge.className).not.toContain('text-danger');
    });

    it('a layout finding in the local folder asks for attention', async () => {
      report.mockResolvedValue(base({
        sources: [{ ...folder, layout: [{ code: 'near_category_name', path: 'Intel_Driven' }] }, main],
      }));
      renderPanel();
      expect((await screen.findByText('Needs attention')).className).toContain('text-warning');
    });

    it('an outdated kit in the own repository asks for attention', async () => {
      report.mockResolvedValue(base({ sources: [{ ...own, kitOutdated: true }, main] }));
      renderPanel();
      expect((await screen.findByText('Needs attention')).className).toContain('text-warning');
    });

    it('a source in error turns the card red, whichever source it is', async () => {
      report.mockResolvedValue(base({
        sources: [own, { ...main, status: 'error', error: 'Could not reach the test repository' }],
      }));
      renderPanel();
      expect((await screen.findByText('Sync failed')).className).toContain('text-danger');
    });

    it('no findings at all reads No problems', async () => {
      report.mockResolvedValue(base({ sources: [own, main] }));
      renderPanel();
      expect((await screen.findAllByText('No problems'))[0].className).toContain('text-accent');
    });
  });

  it('names overrides by source label, not by key', async () => {
    report.mockResolvedValue(base({
      sources: [
        src({ kind: 'own', provenance: 'own', url: 'https://git.example.com/org/mine.git' }),
        src({ kind: 'main', provenance: 'upstream', url: 'https://github.com/org/f0_library.git' }),
      ],
      overrides: [{ uuid: 'u1', name: 'Shared test', winner: 'own', hidden: 'upstream' }],
    }));
    renderPanel();
    const section = (await screen.findByRole('heading', { name: 'Overrides' })).closest('section')!;
    expect(within(section).getByRole('listitem')).toHaveTextContent(
      'Shared test: the Your library version is used, the f0_library one is hidden',
    );
  });
});
