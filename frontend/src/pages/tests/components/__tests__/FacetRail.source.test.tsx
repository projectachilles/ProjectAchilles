import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { FacetRail } from '../FacetRail';
import { DEFAULT_FILTERS, computeFacetCounts, filterTests, type FacetCounts, type FilterContext } from '../../filterTests';
import type { TestMetadata } from '@/types/test';

const ctx: FilterContext = { favorites: new Set(), recentUuids: [], executedUuids: null, builtUuids: null };
const t = (uuid: string, source: TestMetadata['source']) => ({ uuid, name: uuid, source }) as TestMetadata;
const tests = [t('a', 'upstream'), t('b', 'upstream'), t('c', 'own'), t('d', 'custom')];

function rail(sources: FacetCounts['sources'], onChange = vi.fn(), source: string | null = null) {
  const counts: FacetCounts = { total: 4, categories: [], targets: [], threatActors: [], sources };
  render(
    <FacetRail counts={counts} filters={{ ...DEFAULT_FILTERS, source }} showNotRunYet={false} showHasBinary={false}
      onChange={onChange} sourceLabels={{ upstream: 'f0_library', own: 'Your library', custom: 'Local folder' }} />,
  );
  return onChange;
}

describe('Source facet', () => {
  it('counts the sources present among the tests', () => {
    expect(computeFacetCounts(tests, DEFAULT_FILTERS, ctx).sources).toEqual([
      { value: 'upstream', count: 2 }, { value: 'custom', count: 1 }, { value: 'own', count: 1 },
    ]);
  });

  it('source facet hidden with one source', () => {
    rail([{ value: 'upstream', count: 4 }]);
    expect(screen.queryByText('Source')).toBeNull();
  });

  it('shows the labels and writes the provenance key', () => {
    const onChange = rail([{ value: 'upstream', count: 2 }, { value: 'own', count: 1 }]);
    expect(screen.getByText('Source')).toBeTruthy();
    screen.getByText('Your library').click();
    expect(onChange).toHaveBeenCalledWith({ source: 'own' });
  });

  it('source facet filters the list', () => {
    const out = filterTests(tests, { ...DEFAULT_FILTERS, source: 'own' }, ctx);
    expect(out.map((x) => x.uuid)).toEqual(['c']);
  });

  it('a stale source filter stays visible and can be cleared', () => {
    const onChange = rail([{ value: 'upstream', count: 4 }], vi.fn(), 'own');
    expect(screen.getByText('Source')).toBeTruthy();
    const row = screen.getByText('Your library').closest('button')!;
    expect(row.className).toContain('bg-accent-dim');
    row.click();
    expect(onChange).toHaveBeenCalledWith({ source: null });
    expect(filterTests(tests, { ...DEFAULT_FILTERS, source: null }, ctx)).toHaveLength(4);
  });
});
