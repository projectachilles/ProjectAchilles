import type { LibrarySourceStatus } from '@/types/test';

/** A repository's name from its URL: the last path segment without `.git` (empty when there is none). */
export function repoName(url: string | null | undefined): string {
  const last = (url ?? '').split(/[?#]/)[0].split('/').filter(Boolean).pop() ?? '';
  return last.replace(/\.git$/, '');
}

/** Name of a test library source: "Local folder", "Your library", or the main library's repository name. */
export function sourceLabel(s: Pick<LibrarySourceStatus, 'kind' | 'url'>): string {
  if (s.kind === 'folder') return 'Local folder';
  if (s.kind === 'own') return 'Your library';
  return repoName(s.url) || 'Main library';
}

/** Labels by provenance key (`custom`, `own`, `upstream`), as the Source facet shows them. */
export function labelsByProvenance(sources: LibrarySourceStatus[] | undefined): Record<string, string> {
  const labels: Record<string, string> = { custom: 'Local folder', own: 'Your library', upstream: 'Main library' };
  for (const s of sources ?? []) labels[s.provenance] = sourceLabel(s);
  return labels;
}

const STATE_ORDER: LibrarySourceStatus['status'][] = ['error', 'syncing', 'never_synced', 'synced'];

/** The worst state among the sources: error, then syncing, then never synced, then synced. */
export function worstStatus(sources: LibrarySourceStatus[]): LibrarySourceStatus['status'] {
  return STATE_ORDER.find((st) => sources.some((s) => s.status === st)) ?? 'synced';
}

/** One line per source: `<label>: <branch> (<commit7>) · <status>`; a folder has no branch or commit: `Local folder · synced`. */
export function sourceTooltipLine(s: LibrarySourceStatus): string {
  const status = s.status.replace('_', ' ');
  const where = s.branch ? `: ${s.branch}${s.commitHash ? ` (${s.commitHash.slice(0, 7)})` : ''}` : '';
  return `${sourceLabel(s)}${where} · ${status}`;
}
