/**
 * Per-deck metadata (date / title / filename / ownership / category), read from
 * extracted/<id>/presentation.json. Ported from raycast-slide-search
 * (datemeta.ts + ownership.ts + category.ts), READ-ONLY.
 *
 * Scanning ~600 presentation.json files per keystroke is too slow, so the index
 * is built once and cached as JSON in the app's userData dir; we re-scan only
 * when a newer presentation.json appears (mtime check) — so the parallel
 * extraction pipeline writing new decks invalidates the cache automatically.
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ownerMatcher, normaliseName, resolveOwnerNames, type OwnerMatcher } from './owners'

export type Ownership = 'mine' | 'others' | 'unknown'

export interface DeckMeta {
  title: string
  date: string | null
  dateSource: 'created' | 'modified' | 'none'
  created: string | null
  modified: string | null
  filename: string
  sourcePath: string
  ownership: Ownership
  author: string // raw PPTX author (or last_modified_by fallback); '' when none — for display
  category: string
}
export type DeckMetaIndex = Record<string, DeckMeta>

// --- ownership ---
// "Mine" = the deck's author (or last_modified_by) matches one of the owner names — a setting
// (config.json `ownerNames`, default = the OS account's names; see owners.ts). Recomputed here from
// the raw PPTX fields rather than trusting the pipeline's stamped `ownership`, which ppt-archive's
// tools/ownership.py derives from hardcoded names; the stamp is used only when both fields are absent.
let memo: { archiveRoot: string; extractedIdentity: string; index: DeckMetaIndex } | null = null // in-memory deck index
let ownerNames: string[] | null = null
let ownerKey = ''
let isMine: OwnerMatcher = () => false

function ensureOwners(): void {
  if (ownerNames === null) setOwnerNames(resolveOwnerNames(undefined).names)
}

/** Set the names whose decks count as "mine". A change drops the in-memory index (the on-disk cache is keyed by them too). */
export function setOwnerNames(names: readonly string[]): void {
  const key = JSON.stringify(names.map(normaliseName).filter(Boolean))
  if (ownerNames !== null && key === ownerKey) return
  ownerNames = [...names]
  ownerKey = key
  isMine = ownerMatcher(names)
  memo = null
}

export function resolveOwnership(
  meta: { ownership?: string; author?: string | null; last_modified_by?: string | null },
  mine: OwnerMatcher
): Ownership {
  const a = String(meta.author ?? '').trim()
  const l = String(meta.last_modified_by ?? '').trim()
  if (!a && !l) {
    const stamped = meta.ownership
    return stamped === 'mine' || stamped === 'others' ? stamped : 'unknown'
  }
  if (mine(a) || mine(l)) return 'mine'
  return 'others'
}

// --- category (mirrors tools/category.py) ---
const ANCHORS: readonly string[] = [
  '2 Training & Presentations',
  'AICC Files',
  'Academic Productivity',
  '3 Teaching and Learning',
  'Czech Language Project',
  '0 Documents'
]
const MAX_CATEGORY_DEPTH = 2
const PREFIX_RE = /^(?:\d+[a-z]?[.)]?|[A-Za-z])\s*[-.]?\s+/
function splitPath(p: string): string[] {
  return p.trim().replace(/\\/g, '/').split('/').filter((s) => s && s !== '.')
}
function stripPrefix(seg: string): string {
  const cleaned = seg.replace(PREFIX_RE, '').trim()
  return cleaned || seg.trim()
}
function deriveCategory(sourcePath: string | null | undefined): string {
  if (!sourcePath) return ''
  const segments = splitPath(sourcePath)
  if (segments.length < 2) return ''
  const folders = segments.slice(0, -1)
  let anchorIdx = -1
  let matched: string | null = null
  for (const anchor of ANCHORS) {
    const idx = folders.indexOf(anchor)
    if (idx !== -1) {
      anchorIdx = idx
      matched = anchor
      break
    }
  }
  if (matched !== null) {
    const after = folders.slice(anchorIdx + 1, anchorIdx + 1 + MAX_CATEGORY_DEPTH)
    const raw = after.length > 0 ? after : [matched]
    return raw.map(stripPrefix).join(' / ')
  }
  return stripPrefix(folders[folders.length - 1])
}
function resolveCategory(meta: { category?: string | null; source_path?: string | null }): string {
  const stamped = (meta.category ?? '').trim()
  if (stamped) return stamped
  return deriveCategory(meta.source_path)
}

export function categoryMatches(category: string | null | undefined, sub: string): boolean {
  const needle = sub.trim().toLowerCase()
  if (!needle) return true
  if (!category) return false
  return category.toLowerCase().includes(needle)
}
export function deckMatchesSubstring(meta: DeckMeta | undefined, presentationId: string, sub: string): boolean {
  const needle = sub.toLowerCase()
  if (presentationId.toLowerCase().includes(needle)) return true
  if (!meta) return false
  return meta.filename.toLowerCase().includes(needle) || meta.title.toLowerCase().includes(needle)
}

// --- scan + cache ---
interface PMeta {
  title?: string
  source_file?: string
  source_path?: string
  created_date?: string
  modified_date?: string
  ownership?: string
  author?: string
  last_modified_by?: string
  category?: string
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readDeckMetadata(path: string): PMeta | undefined {
  try {
    const saved: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!isRecord(saved) || !isRecord(saved.metadata)) return undefined
    return Object.fromEntries(Object.entries(saved.metadata).filter(([, value]) => typeof value === 'string'))
  } catch {
    return undefined
  }
}

function isDeckMetaIndex(value: unknown): value is DeckMetaIndex {
  return isRecord(value) && Object.values(value).every((row) => isRecord(row) &&
    ['title', 'filename', 'sourcePath', 'author', 'category'].every((key) => typeof row[key] === 'string') &&
    ['date', 'created', 'modified'].every((key) => row[key] === null || typeof row[key] === 'string') &&
    (row.dateSource === 'created' || row.dateSource === 'modified' || row.dateSource === 'none') &&
    (row.ownership === 'mine' || row.ownership === 'others' || row.ownership === 'unknown'))
}

const CACHE_VERSION = 5 // the derived index belongs to one physical extracted directory
const CACHE_FILENAME = 'deck-meta-cache.json'

function extractedRoot(archiveRoot: string): string {
  return join(archiveRoot, 'extracted')
}

function extractedIdentity(archiveRoot: string): string | null {
  try {
    const stat = statSync(extractedRoot(archiveRoot), { bigint: true })
    return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : null
  } catch {
    return null
  }
}

function scanDeckMeta(archiveRoot: string): { index: DeckMetaIndex; newestMtimeMs: number } {
  const root = extractedRoot(archiveRoot)
  const index: DeckMetaIndex = {}
  let newestMtimeMs = 0
  let entries: string[] = []
  try {
    entries = readdirSync(root)
  } catch {
    return { index, newestMtimeMs }
  }
  for (const id of entries) {
    const pj = join(root, id, 'presentation.json')
    let st
    try {
      st = statSync(pj)
    } catch {
      continue
    }
    if (!st.isFile()) continue
    if (st.mtimeMs > newestMtimeMs) newestMtimeMs = st.mtimeMs
    const meta = readDeckMetadata(pj)
    const created = meta?.created_date?.trim() || ''
    const modified = meta?.modified_date?.trim() || ''
    let date: string | null = null
    let dateSource: DeckMeta['dateSource'] = 'none'
    if (created) {
      date = created
      dateSource = 'created'
    } else if (modified) {
      date = modified
      dateSource = 'modified'
    }
    index[id] = {
      title: meta?.title?.trim() || id,
      date,
      dateSource,
      created: created || null,
      modified: modified || null,
      filename: meta?.source_file?.trim() || `${id}.pptx`,
      sourcePath: meta?.source_path?.trim() || '',
      ownership: resolveOwnership(meta ?? {}, isMine),
      author: String(meta?.author ?? meta?.last_modified_by ?? '').trim(),
      category: resolveCategory(meta ?? {})
    }
  }
  return { index, newestMtimeMs }
}

function currentNewestMtime(archiveRoot: string): number {
  const root = extractedRoot(archiveRoot)
  let newest = 0
  let entries: string[] = []
  try {
    entries = readdirSync(root)
  } catch {
    return 0
  }
  for (const id of entries) {
    try {
      const st = statSync(join(root, id, 'presentation.json'))
      if (st.isFile() && st.mtimeMs > newest) newest = st.mtimeMs
    } catch {
      /* skip */
    }
  }
  return newest
}


/**
 * Drop the cached deck index (in-memory memo + on-disk cache) so the next load rescans.
 * Call after any store mutation that mtime-invalidation can't see — chiefly DELETES (removing a
 * deck doesn't bump any mtime), but also imports, so new/removed decks show without an app restart.
 */
export function invalidateDeckMeta(cacheDir: string): void {
  memo = null
  try {
    rmSync(join(cacheDir, CACHE_FILENAME), { force: true })
  } catch {
    /* best-effort */
  }
}

/** Load the deck-meta index, cached on disk (mtime-invalidated) + in memory. */
export function loadDeckMeta(archiveRoot: string, cacheDir: string): DeckMetaIndex {
  ensureOwners()
  const identity = extractedIdentity(archiveRoot)
  if (!identity) {
    memo = null
    return {}
  }
  if (memo?.archiveRoot === archiveRoot && memo.extractedIdentity === identity) return memo.index
  const cachePath = join(cacheDir, CACHE_FILENAME)
  try {
    const cached: unknown = JSON.parse(readFileSync(cachePath, 'utf8'))
    if (isRecord(cached) && cached.version === CACHE_VERSION && cached.archiveRoot === archiveRoot &&
        cached.extractedIdentity === identity && cached.owners === ownerKey && typeof cached.newestMtimeMs === 'number' &&
        Number.isFinite(cached.newestMtimeMs) && isDeckMetaIndex(cached.index) &&
        currentNewestMtime(archiveRoot) <= cached.newestMtimeMs && extractedIdentity(archiveRoot) === identity) {
      memo = { archiveRoot, extractedIdentity: identity, index: cached.index }
      return cached.index
    }
  } catch {
    /* no/stale cache → rescan */
  }
  const scanned = scanDeckMeta(archiveRoot)
  if (extractedIdentity(archiveRoot) !== identity) return scanned.index
  try {
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(
      cachePath,
      JSON.stringify({ version: CACHE_VERSION, newestMtimeMs: scanned.newestMtimeMs, archiveRoot, extractedIdentity: identity, owners: ownerKey, index: scanned.index }),
      'utf8'
    )
  } catch {
    /* best-effort cache */
  }
  memo = { archiveRoot, extractedIdentity: identity, index: scanned.index }
  return scanned.index
}

/** Distinct categories with deck counts, most common first (for the dropdown). */
export function categoryList(index: DeckMetaIndex): { category: string; count: number }[] {
  const counts = new Map<string, number>()
  for (const id of Object.keys(index)) {
    const cat = index[id].category?.trim()
    if (!cat) continue
    counts.set(cat, (counts.get(cat) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category))
}
