import type { Dialog } from 'electron'
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync, rmSync } from 'fs'
import { basename, join } from 'path'
import { archiveResults, listDecks, searchImages, type SearchFilters } from './archive'
import { invalidateDeckMeta } from './deckmeta'
import { othersLibraryActivity, runIngest } from './ingest'
import { foldersOverlap } from './settings-rules'
import type { AppHandle } from './app-handle'

interface Dependencies {
  appHandle: AppHandle
  dialog: Pick<Dialog, 'showOpenDialog' | 'showMessageBox'>
  archiveRoot: () => string
  archiveAvailable: () => boolean
  othersArchiveRootResolved: () => string
  othersArchiveAvailable: () => boolean
  readConfig: () => { othersArchiveRoot?: string }
  writeConfig: (patch: { othersArchiveRoot: string }) => unknown
  cacheDir: () => string
  python: () => string
  sendConvertLine: (line: string) => void
}

// Core A overwrites nested media and screenshots before it writes presentation.json.
// Compare metadata throughout each shortlisted deck without reading the media or following links.
function decksOnDisk(extracted: string, ids: string[]): string | undefined {
  const snapshot = createHash('sha256')
  function visit(path: string, requireDirectory: boolean): boolean {
    const entry = lstatSync(path, { bigint: true })
    if (requireDirectory && !entry.isDirectory()) return false
    if (!entry.isDirectory() && !entry.isFile()) return false
    snapshot.update(JSON.stringify(path))
    snapshot.update(`${entry.dev}:${entry.ino}:${entry.mode}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}\n`)
    if (entry.isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        if (!visit(join(path, name), false)) return false
      }
    }
    return true
  }

  try {
    const folder = lstatSync(extracted, { bigint: true })
    if (!folder.isDirectory()) return undefined
    snapshot.update(`${folder.dev}:${folder.ino}\n`)
    for (const id of ids) {
      if (!visit(join(extracted, id), true)) return undefined
    }
    return snapshot.digest('hex')
  } catch {
    return undefined
  }
}

// Even a pipeline that finished while a confirmation was open invalidates that approval.
function checkActivity(version?: number) {
  const current = othersLibraryActivity()
  if (current.busy) return { ok: false, deleted: 0, reason: current.busy } as const
  if (version !== undefined && current.version !== version) return { ok: false, deleted: 0, changed: true } as const
  return { ok: true, version: current.version } as const
}

function hasDeckFolders(extracted: string, excluding?: ReadonlySet<string>): boolean {
  return readdirSync(extracted, { withFileTypes: true }).some(entry => entry.isDirectory() && !excluding?.has(entry.name))
}

export function install(deps: Dependencies): void {
  const { appHandle, dialog, archiveRoot, archiveAvailable, othersArchiveRootResolved, othersArchiveAvailable, readConfig, writeConfig, cacheDir, python, sendConvertLine } = deps
  function checkedDeletionRoot(root: string) {
    try {
      const path = realpathSync.native(root)
      if (foldersOverlap(path, archiveRoot())) return undefined
      const stat = lstatSync(path, { bigint: true })
      if (stat.isDirectory()) return { path, device: stat.dev, inode: stat.ino }
    } catch {
      return undefined
    }
    return undefined
  }

  function deletionStillApproved(approved: NonNullable<ReturnType<typeof checkedDeletionRoot>>): boolean {
    const current = checkedDeletionRoot(othersArchiveRootResolved())
    return current?.path === approved.path && current.device === approved.device && current.inode === approved.inode
  }

  // --- Others' Library (Scenario A, ADR-0031): a separate store for other people's decks ---
  appHandle('settings:choose-others-folder', async () => {
    const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
    if (r.canceled || !r.filePaths[0]) return null
    const picked = r.filePaths[0]
    // Never let the Others' Library overlap the personal archive — that would defeat the separation.
    if (foldersOverlap(picked, archiveRoot())) {
      await dialog.showMessageBox({ type: 'warning', buttons: ['OK'], message: "That folder overlaps your own archive.", detail: 'Pick a separate location for the Others’ Library so other people’s slides never mix into your archive.' })
      return readConfig().othersArchiveRoot ?? null
    }
    writeConfig({ othersArchiveRoot: picked })
    return picked
  })
  // Purge the whole Others' Library (its built store only) — never touches the personal archive.
  appHandle('settings:clear-others-library', async () => {
    const initial = checkActivity()
    if (!initial.ok) return initial
    const root = othersArchiveRootResolved()
    const approved = checkedDeletionRoot(root)
    if (!approved) return { ok: false }
    const res = await dialog.showMessageBox({
      type: 'warning',
      buttons: ['Cancel', 'Clear it'],
      defaultId: 0,
      cancelId: 0,
      message: 'Clear the Others’ Library?',
      detail: `Deletes everything imported into ${root}. Your own archive is untouched.`
    })
    if (res.response !== 1) return { ok: false, cancelled: true }
    const confirmed = checkActivity(initial.version)
    if (!confirmed.ok) return confirmed
    if (!deletionStillApproved(approved)) return { ok: false, changed: true }
    try {
      for (const sub of ['extracted', 'registry', 'media-store']) {
        rmSync(join(approved.path, sub), { recursive: true, force: true })
      }
    } catch {
      return { ok: false, reason: 'incomplete' }
    } finally {
      invalidateDeckMeta(cacheDir())
    }
    return { ok: true }
  })

  // Delete-by-filter (ADR-0031): remove every Others' Library deck matching the current query +
  // filters, then rebuild the index from what remains. No filter → deletes the whole library.
  // Scoped to the Others' Library only — never the personal archive.
  appHandle('others:delete-matching', async (_e, query: string, filters: SearchFilters) => {
    const initial = checkActivity()
    if (!initial.ok) return initial
    const root = othersArchiveRootResolved()
    const approved = checkedDeletionRoot(root)
    if (!approved || !othersArchiveAvailable()) return { ok: false, deleted: 0, reason: 'unchecked' }
    const f: SearchFilters = { ...filters, owner: 'all', library: 'others' }
    // Decks matching the deck-level filters; narrowed to those with matching content when there's free text.
    const ids = new Set<string>()
    try {
      for (const d of await listDecks(root, cacheDir(), f)) ids.add(d.id)
    } catch {
      /* none */
    }
    const q = (query ?? '').trim()
    if (q.length >= 2 && ids.size) {
      const hit = new Set<string>()
      try {
        for (const c of await archiveResults(root, cacheDir(), q, f)) {
          if (c.representative.deck) hit.add(c.representative.deck)
          for (const m of c.members) if (m.deck) hit.add(m.deck)
        }
      } catch {
        /* none */
      }
      try {
        for (const im of await searchImages(root, q, 1000)) if (im.deck) hit.add(im.deck)
      } catch {
        /* none */
      }
      for (const id of [...ids]) if (!hit.has(id)) ids.delete(id)
    }
    const listed = checkActivity(initial.version)
    if (!listed.ok) return listed
    const idList = [...ids].filter(Boolean)
    if (idList.length === 0 || idList.some((id) => id === '.' || id === '..' || basename(id) !== id)) return { ok: false, deleted: 0 }
    const extracted = join(approved.path, 'extracted')
    const asked = decksOnDisk(extracted, idList)
    if (asked === undefined) return { ok: false, deleted: 0, reason: 'unchecked' }
    // Without the engine, wiping the registry would hide every surviving deck from search.
    const checkEngine = () => {
      try {
        if (!archiveAvailable() && hasDeckFolders(extracted, ids)) return { ok: false, deleted: 0, reason: 'engine' }
      } catch {
        return { ok: false, deleted: 0, reason: 'unchecked' }
      }
    }
    const unavailable = checkEngine()
    if (unavailable) return unavailable
    const res = await dialog.showMessageBox({
      type: 'warning',
      buttons: ['Cancel', `Delete ${idList.length}`],
      defaultId: 0,
      cancelId: 0,
      message: `Delete ${idList.length} presentation${idList.length === 1 ? '' : 's'} from your Others' Library?`,
      detail: 'Removed from this separate store only — your own archive and the source files are untouched.'
    })
    if (res.response !== 1) return { ok: false, cancelled: true }
    // Anything different from what was asked about (an import or a sync got there first) → delete nothing.
    const confirmed = checkActivity(initial.version)
    if (!confirmed.ok) return confirmed
    if (!deletionStillApproved(approved) || decksOnDisk(extracted, idList) !== asked) {
      return { ok: false, deleted: 0, changed: true }
    }
    const unavailableNow = checkEngine()
    if (unavailableNow) return unavailableNow

    // A failed removal may already have deleted the manifest. Finish the approved list
    // and rebuild now, since a retry may no longer find that deck.
    let incomplete = false
    const remove = (path: string) => {
      try {
        rmSync(path, { recursive: true, force: true })
      } catch {
        incomplete = true
      }
    }
    for (const id of idList) remove(join(extracted, id))
    remove(join(approved.path, 'registry'))
    remove(join(approved.path, 'media-store'))
    invalidateDeckMeta(cacheDir())
    let indexed = false
    try {
      if (!hasDeckFolders(extracted)) indexed = true
      else if (archiveAvailable()) {
        const rebuild = await runIngest({ engineRoot: archiveRoot(), dataRoot: approved.path, python: python(), mode: 'reindex' }, sendConvertLine)
        indexed = rebuild.ok
      }
    } catch {
      // Deletion already happened. Report a failed rebuild separately from the deletion.
    }
    if (!indexed) {
      await dialog.showMessageBox({
        type: 'warning',
        buttons: ['OK'],
        message: 'SlideWell couldn’t rebuild the search index for Others’ Library.',
        detail: 'Search may miss presentations. The next successful import into Others’ Library will rebuild the index.'
      })
    }
    if (incomplete) return { ok: false, reason: 'incomplete' }
    return { ok: true, deleted: idList.length }
  })
}
