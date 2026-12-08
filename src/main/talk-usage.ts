/**
 * Which TalkWeaver talks use which pooled image. SlideWell owns this data (ADR-0026): a read-only scan
 * of the vault's talk Markdown (`*-outline.md`) fills tables in well.db, which TalkWeaver can read
 * later. The vault is only ever opened for reading. The one write on this path is the scan's
 * replace script, and it opens well.db only through `checkWellDb` (never a symlinked well.db, never a
 * well folder inside the vault).
 *
 * talk_image_use: one row per (image, talk, slide) the talk references.
 *   image_id       7-hex pool id, the same id as well_fts.id (no `img-` prefix)
 *   talk_rel_path  the talk's outline file, relative to the vault root
 *   talk_title     the talk's title (frontmatter, else `#` heading, else the file name)
 *   slide          1-based slide number as TalkWeaver numbers slides, or 0 when it is not certain
 *   scanned_at     ISO time of the scan that wrote the row
 * talk_usage_meta: key/value rows saying what the snapshot describes: vault_root (real path of the
 *   vault scanned), vault_identity (checked directory device and inode), scanned_at, talks, refs.
 * A scan replaces both in ONE transaction, and only after the whole vault was read: a failed or
 * superseded scan leaves the previous snapshot untouched.
 */
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, basename, sep } from 'node:path'
import { query, runScript, sqlString as q } from './sqlite'
import { extractTalkRefs } from './talk-refs'
import type { TalkUse } from '../preload/index'

export type { TalkUse }
export type UsageMap = Map<string, TalkUse[]>
export interface ScanSummary { talks: number; references: number; images: number }
type BlockedRead = { folders: readonly string[] } | { outline: string }
type InputIdentity = { path: string; stamp: string }
interface PreparedWrite {
  inputs: InputIdentity[] | null
  rows: Array<[string, string, string, number]>
  summary: ScanSummary
}
export interface PoolCheckState extends CheckedVault {
  poolKey: string
  blocked?: BlockedRead
  write?: PreparedWrite
}
export type KeptReason = 'vault-unavailable' | 'read-failed' | 'db-refused' | 'superseded' | 'write-failed'
export type ScanOutcome =
  | { status: 'ok'; summary: ScanSummary; poolKey: string }
  | { status: 'unchanged' }
  | { status: 'kept'; reason: KeptReason; detail?: string; poolState?: PoolCheckState }

const real = (p: string): string | null => {
  try { return realpathSync(p) } catch { return null }
}
export interface CheckedVault { vault: string; vaultIdentity: string }

export function resolveVault(root: string): CheckedVault | null {
  const vault = real(root)
  if (!vault) return null
  try {
    const st = statSync(vault, { bigint: true })
    return st.isDirectory() ? { vault, vaultIdentity: `${st.dev}:${st.ino}` } : null
  } catch { return null }
}
export function sameVault(current: CheckedVault | null | undefined, expected: CheckedVault): boolean {
  return current?.vault === expected.vault && current.vaultIdentity === expected.vaultIdentity
}
const inside = (child: string, parent: string): boolean => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep)

type CheckedWellDb = CheckedVault & { ok: true; file: string; fileIdentity: string | null }
export type WellDbCheck =
  | CheckedWellDb
  | { ok: false; reason: string; vaultUnavailable?: true }

export function sameWellDb(current: WellDbCheck, expected: CheckedWellDb): boolean {
  return current.ok && sameVault(current, expected) &&
    current.file === expected.file && current.fileIdentity === expected.fileIdentity
}

/**
 * The one containment check for every writable open of well.db on the talk-usage path. Returns the
 * file to open (inside the REAL well folder) only when all of these hold:
 *  - the vault and the well folder both resolve to real paths (no answer means no write);
 *  - well.db is not a symlink, dangling or not (lstat; the write also opens with -nofollow), and
 *    has no second hard link (st_nlink 1), so its data cannot also be a file inside the vault;
 *  - the real well folder is neither the real vault root nor inside it.
 */
export function checkWellDb(wellRoot: string, vaultRoot: string): WellDbCheck {
  const v = resolveVault(vaultRoot)
  if (!v) return { ok: false, reason: 'the vault folder could not be resolved', vaultUnavailable: true }
  const w = real(wellRoot)
  if (!w) return { ok: false, reason: 'the well folder could not be resolved' }
  if (inside(w, v.vault)) return { ok: false, reason: 'the well folder is inside the vault' }
  const file = join(w, 'well.db')
  let fileIdentity: string | null = null
  try {
    const st = lstatSync(file, { bigint: true })
    if (st.isSymbolicLink()) return { ok: false, reason: 'well.db is a symbolic link' }
    // a hard link shares its data with another path, which may be inside the vault
    if (st.nlink > 1n) return { ok: false, reason: 'well.db has more than one hard link' }
    fileIdentity = `${st.dev}:${st.ino}`
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return { ok: false, reason: 'well.db could not be checked' }
  }
  return { ...v, ok: true, file, fileIdentity }
}

// Readers require both the canonical path and directory identity in talk_usage_meta. An in-flight
// SQLite write can still commit after a vault switch, so the binding describes the scanned vault,
// even when the configured path now names a different one.
const SCHEMA = `CREATE TABLE IF NOT EXISTS talk_image_use (
  image_id TEXT NOT NULL, talk_rel_path TEXT NOT NULL, talk_title TEXT NOT NULL,
  slide INTEGER NOT NULL DEFAULT 0, scanned_at TEXT NOT NULL,
  PRIMARY KEY (image_id, talk_rel_path, slide)
);
CREATE INDEX IF NOT EXISTS talk_image_use_talk ON talk_image_use (talk_rel_path);
CREATE TABLE IF NOT EXISTS talk_usage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`

const SKIP_DIRS = new Set(['_assets', 'cache', 'node_modules', '_SLIDE-VERSIONS'])
// `before-convert-*` holds copies a PowerPoint convert kept of files it replaced (src/main/convert.ts).
const skipDir = (name: string): boolean => SKIP_DIRS.has(name) || name.startsWith('before-convert-')
const isOutlineName = (n: string): boolean => /-outline\.md$/i.test(n)

/** Is this vault-relative path one a scan would treat as a talk outline? */
export function isTalkOutlinePath(rel: string): boolean {
  if (!rel || !isOutlineName(rel)) return false
  const parts = rel.split(/[\\/]/)
  return parts.every((p) => p !== '' && p !== '..' && !p.startsWith('.') && !(skipDir(p) && p !== parts[parts.length - 1]))
}

/**
 * Should a change at this vault-relative path trigger a rescan? A talk outline, a folder (which may
 * hold or lose talks), a pool image `_assets/img-*` appearing or going (`event` 'rename'; a
 * rewrite of an existing pool file, 'change', does not alter pool membership), or the `_assets`
 * entry itself renamed or replaced.
 */
export function isVaultChangeRelevant(rel: string, event?: string): boolean {
  if (isTalkOutlinePath(rel)) return true
  // the pool entry itself renamed or replaced (a symlinked `_assets` re-pointed, a folder swapped in)
  if (rel === '_assets') return event === undefined || event === 'rename'
  if (/^_assets[\\/]img-[^\\/]+$/.test(rel)) return event === undefined || event === 'rename'
  const parts = rel.split(/[\\/]/)
  if (parts.some((p) => p.startsWith('.') || skipDir(p))) return false
  return !/\.[A-Za-z0-9]{1,6}$/.test(parts[parts.length - 1]) // no extension: probably a folder
}

/** Vault-relative talk outlines, or `ok: false` when any directory could not be read. */
export function findTalkFiles(vaultRoot: string, rememberDirectory?: (path: string) => void):
  | { files: string[]; ok: true }
  | { files: string[]; ok: false; unreadableFolders: string[] } {
  const out: string[] = []
  const unreadableFolders: string[] = []
  const walk = (rel: string, depth: number): void => {
    if (depth > 6) return
    const path = join(vaultRoot, rel)
    rememberDirectory?.(path)
    let entries
    try { entries = readdirSync(path, { withFileTypes: true }) } catch { unreadableFolders.push(rel); return }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      const r = rel ? join(rel, e.name) : e.name
      if (e.isDirectory()) { if (!skipDir(e.name)) walk(r, depth + 1) }
      else if (e.isFile() && isOutlineName(e.name)) out.push(r)
    }
  }
  walk('', 0)
  const files = out.sort()
  return unreadableFolders.length ? { files, ok: false, unreadableFolders } : { files, ok: true }
}

function folderStillUnreadable(vault: string, rel: string): boolean {
  const path = join(vault, rel)
  try {
    if (realpathSync(path) !== path) return false // a replaced directory needs a fresh walk
    readdirSync(path, { withFileTypes: true })
    return false
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return code !== 'ENOENT' && code !== 'ENOTDIR'
  }
}

function outlineStillUnreadable(vault: string, rel: string): boolean {
  const path = join(vault, rel)
  try {
    // A replacement with a link or non-file must be reconsidered by the regular walk.
    if (realpathSync(path) !== path || !lstatSync(path).isFile()) return false
    readFileSync(path, 'utf8')
    return false
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP'
  }
}

function blockedRead(state: PoolCheckState, blocked: BlockedRead): ScanOutcome {
  const detail = 'folders' in blocked ? 'a folder in the vault could not be read' : 'a talk could not be read'
  return { status: 'kept', reason: 'read-failed', detail, poolState: { ...state, blocked } }
}

/** The ids in the vault's pool, or null when the pool exists but could not be read. */
export function readPool(vault: string): Set<string> | null {
  const dir = join(vault, '_assets')
  try {
    lstatSync(dir)
  } catch (e) {
    // only a genuinely absent `_assets` is an empty pool
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? new Set() : null
  }
  const pool = new Set<string>()
  try {
    // follows a symlinked `_assets`; an unavailable target is a read error, not an empty pool
    for (const f of readdirSync(dir)) {
      const m = /^img-(?:img-)?([0-9a-f]{7,})\.[A-Za-z0-9]{2,5}$/i.exec(f)
      if (m) pool.add(m[1].toLowerCase().slice(0, 7))
    }
  } catch {
    return null
  }
  return pool
}

function inputStamp(path: string): string | null {
  try {
    const st = lstatSync(path, { bigint: true })
    if (!st.isFile() && !st.isDirectory()) return null
    return `${st.dev}:${st.ino}:${st.mode}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
  } catch {
    return null
  }
}

/**
 * Read every talk and replace the usage snapshot in one transaction. Read-only on the vault.
 * Check that the database is available before walking. A recovery check skips an unchanged
 * published pool. After a read failure, it probes only
 * the blocked folders or outline before doing a fresh walk.
 * `isCurrent` lets the caller drop a result whose vault is no longer the current one; it is asked
 * again immediately before the write.
 */
export async function scanTalkUsage(
  root: string, vaultRoot: string, isCurrent: () => boolean = () => true, knownPool?: PoolCheckState
): Promise<ScanOutcome> {
  const checked = checkWellDb(root, vaultRoot)
  if (!checked.ok) {
    if (checked.vaultUnavailable) return { status: 'kept', reason: 'vault-unavailable' }
    return { status: 'kept', reason: 'db-refused', detail: checked.reason }
  }
  const { vault, vaultIdentity } = checked
  const pool = readPool(vault)
  if (!pool) return { status: 'kept', reason: 'read-failed', detail: 'the image pool could not be read' }
  const poolKey = [...pool].sort().join(',')
  const state = { vault, vaultIdentity, poolKey }
  const previous = sameVault(knownPool, checked) ? knownPool : undefined
  const blocked = previous?.blocked
  if (blocked) {
    const stillBlocked = 'folders' in blocked
      ? blocked.folders.every((rel) => folderStillUnreadable(vault, rel))
      : outlineStillUnreadable(vault, blocked.outline)
    if (stillBlocked) return poolKey === previous?.poolKey ? { status: 'unchanged' } : blockedRead(state, blocked)
  }
  const pendingWrite = previous?.write
  if (!blocked && !pendingWrite && poolKey === previous?.poolKey) return { status: 'unchanged' }
  let prepared = pendingWrite && poolKey === previous?.poolKey &&
    pendingWrite.inputs?.every(({ path, stamp }) => inputStamp(path) === stamp) ? pendingWrite : undefined
  if (!prepared) {
    let inputs: InputIdentity[] | null = []
    // Stamp directories before listing them, and outlines before reading them. A change during
    // that work invalidates reuse as well. Directory stamps account for new and removed outlines.
    const remember = (path: string): void => {
      if (!inputs) return
      const stamp = inputStamp(path)
      if (stamp === null) inputs = null
      else inputs.push({ path, stamp })
    }
    const found = findTalkFiles(vault, remember)
    if (!found.ok) return blockedRead(state, { folders: found.unreadableFolders })
    const rows: PreparedWrite['rows'] = []
    const images = new Set<string>()
    for (const rel of found.files) {
      const path = join(vault, rel)
      remember(path)
      let text: string
      try { text = readFileSync(path, 'utf8') } catch { return blockedRead(state, { outline: rel }) }
      // a talk's own assets/ copy counts as the pool image, but only when that image is in the pool
      const { title, refs } = extractTalkRefs(text, { pool })
      const t = title || basename(rel).replace(/-outline\.md$/i, '').replace(/-/g, ' ')
      for (const r of refs) { rows.push([r.id, rel, t, r.slide]); images.add(r.id) }
    }
    prepared = { inputs, rows, summary: { talks: found.files.length, references: rows.length, images: images.size } }
  }
  const { rows, summary } = prepared
  const now = new Date().toISOString()
  // values are quoted here and the script is run as written (no placeholder pass), so `?`, `'`, `;`
  // and newlines in titles or paths are data
  const stmts: string[] = [SCHEMA, 'BEGIN IMMEDIATE;', 'DELETE FROM talk_image_use;', 'DELETE FROM talk_usage_meta;']
  for (let i = 0; i < rows.length; i += 200) {
    const batch = rows.slice(i, i + 200).map((r) => `(${q(r[0])}, ${q(r[1])}, ${q(r[2])}, ${r[3]}, ${q(now)})`)
    stmts.push(`INSERT OR IGNORE INTO talk_image_use (image_id, talk_rel_path, talk_title, slide, scanned_at) VALUES ${batch.join(', ')};`)
  }
  const meta: Array<[string, string]> = [
    ['vault_root', vault], ['vault_identity', vaultIdentity], ['scanned_at', now],
    ['talks', String(summary.talks)], ['refs', String(rows.length)]
  ]
  stmts.push(`INSERT INTO talk_usage_meta (key, value) VALUES ${meta.map(([k, v]) => `(${q(k)}, ${q(v)})`).join(', ')};`, 'COMMIT;')
  // checked last, with nothing awaited between these checks and the write
  if (!isCurrent()) return { status: 'kept', reason: 'superseded' }
  const db = checkWellDb(root, vaultRoot)
  if (!db.ok && db.vaultUnavailable) return { status: 'kept', reason: 'superseded' }
  if (!db.ok) return { status: 'kept', reason: 'db-refused', detail: db.reason }
  if (!sameVault(db, checked)) return { status: 'kept', reason: 'superseded' }
  let writeFailure: string | undefined
  try {
    // one sqlite3 process, one connection, one transaction: readers see the old or the new snapshot, never a mix
    await runScript(db.file, stmts.join('\n'), 60000)
  } catch (e) {
    writeFailure = e instanceof Error ? e.message : String(e)
  }
  if (!isCurrent() || !sameVault(resolveVault(vaultRoot), checked)) return { status: 'kept', reason: 'superseded' }
  if (writeFailure !== undefined) {
    return {
      status: 'kept', reason: 'write-failed', detail: writeFailure,
      ...(prepared.inputs && { poolState: { ...state, write: prepared } })
    }
  }
  return { status: 'ok', poolKey, summary }
}

type UsageRow = { image_id: string; talk_rel_path: string; talk_title: string; slide: number | string | null }

/** Group table rows by image; one entry per talk (its earliest slide), talks in title order. */
export function groupUsage(rows: UsageRow[]): UsageMap {
  const out: UsageMap = new Map()
  for (const r of rows) {
    const n = r.slide === null || r.slide === undefined ? 0 : Number(r.slide)
    const slide = n > 0 ? n : null
    const list = out.get(r.image_id) ?? []
    const prev = list.find((u) => u.relPath === r.talk_rel_path)
    if (prev) { if (slide !== null && (prev.slide === null || slide < prev.slide)) prev.slide = slide }
    else list.push({ title: r.talk_title, relPath: r.talk_rel_path, slide })
    out.set(r.image_id, list)
  }
  for (const list of out.values()) list.sort((a, b) => a.title.localeCompare(b.title))
  return out
}

/** Read rows bound to the checked vault. Path-only snapshots become eligible after a rescan. */
export async function loadUsage(root: string, vaultRoot: string | null): Promise<UsageMap> {
  if (!vaultRoot) return new Map()
  const db = checkWellDb(root, vaultRoot)
  if (!db.ok || db.fileIdentity === null) return new Map()
  try {
    // Read the binding and the rows from the same committed SQLite snapshot.
    const rows = await query<UsageRow>(db.file, `
      SELECT image_id, talk_rel_path, talk_title, slide FROM talk_image_use
      WHERE (SELECT value FROM talk_usage_meta WHERE key = 'vault_root') = ?
        AND (SELECT value FROM talk_usage_meta WHERE key = 'vault_identity') = ?`,
      [db.vault, db.vaultIdentity])
    return sameWellDb(checkWellDb(root, vaultRoot), db) ? groupUsage(rows) : new Map()
  } catch {
    return new Map() // tables not created yet
  }
}

/** Absolute path of a talk outline, or null: not an outline, or (after resolving symlinks) outside the vault. */
export function talkAbsPath(vaultRoot: string, relPath: string): string | null {
  if (!isTalkOutlinePath(relPath)) return null
  const v = real(vaultRoot)
  const abs = v ? real(join(v, relPath)) : null
  if (!v || !abs || !inside(abs, v) || abs === v) return null
  try { return statSync(abs).isFile() ? abs : null } catch { return null }
}
