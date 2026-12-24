import type { OthersDeletionResult, SearchFilters } from '../../preload'

export function othersDeletionProblem({ reason, changed }: OthersDeletionResult): string | undefined {
  if (reason === 'import') return 'An import into Others’ Library is running. Nothing deleted. Try again when it finishes.'
  if (reason === 'reindex') return 'SlideWell is rebuilding Others’ Library. Nothing deleted. Try again when it finishes.'
  if (reason === 'unchecked') return 'SlideWell couldn’t check the presentations in Others’ Library. Nothing deleted.'
  if (reason === 'engine') return 'Nothing deleted. Reconnect your archive to rebuild the search index and try again.'
  if (reason === 'incomplete') return 'SlideWell couldn’t finish deleting files. Some may remain in Others’ Library, and search may still show them. Emptying the library in Settings removes both.'
  if (changed) return 'Others’ Library changed. Nothing deleted. Try again.'
}

interface LibraryFilterProps {
  filters: SearchFilters
  patch: (change: Partial<SearchFilters>) => void
}

export function LibraryFilter({ filters, patch }: LibraryFilterProps): JSX.Element {
  return (
        <label className="filter">
          <span className="filter-label">Library</span>
          <div className="scope" role="tablist" aria-label="Which library">
            {(['mine', 'others', 'all'] as const).map((l) => (
              <button
                key={l}
                role="tab"
                aria-selected={filters.library === l}
                className={filters.library === l ? 'scope-tab active' : 'scope-tab'}
                title={l === 'mine' ? 'Your own archive' : l === 'others' ? "Other people's slides (kept separate)" : 'Both libraries'}
                onClick={() => patch({ library: l })}
              >
                {l === 'mine' ? 'Mine' : l === 'others' ? 'Others' : 'All'}
              </button>
            ))}
          </div>
        </label>
  )
}

export function DeleteOthersMatchingButton({ deleteOthersMatching }: { deleteOthersMatching: () => Promise<void> }): JSX.Element {
  return (
          <button
            className="toggle danger"
            onClick={() => void deleteOthersMatching()}
            title="Delete the Others' Library presentations matching the current filter/search (no filter = the whole library). Your own archive is never touched."
          >
            🗑 Delete matching…
          </button>
  )
}
