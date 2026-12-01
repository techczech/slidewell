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
 *   vault scanned), scanned_at, talks, refs.
 * A scan replaces both in ONE transaction, and only after the whole vault was read: a failed or
 * superseded scan leaves the previous snapshot untouched.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, basename, sep } from 'node:path'
import { query, runScript, sqlString as q } from './sqlite'
import { extractTalkRefs } from './talk-refs'
import type { TalkUse } from '../preload/index'

export type { TalkUse }
export type UsageMap = Map<string, TalkUse[]>
export interface ScanSummary { talks: number; references: number; images: number }
type BlockedRead = { vault: string } & ({ folders: readonly string[] } | { outline: string })
type InputIdentity = { path: string; stamp: string }
interface PreparedWrite {
  vault: string
  inputs: InputIdentity[] | null
  rows: Array<[string, string, string, number]>
  summary: ScanSummary
}
export interface PoolCheckState {
  poolKey: string
  blocked?: BlockedRead
  write?: PreparedWrite
}
export type KeptReason = 'vault-unavailable' | 'read-failed' | 'db-refused' | 'superseded' | 'write-failed'
export type ScanOutcome =
  | { status: 'ok'; summary: ScanSummary; poolKey: string }
  | { status: 'unchanged' }
  | { status: 'kept'; reason: KeptReason; detail?: string; poolState?: PoolCheckState }

function dbPath(root: string): string {
  return join(root, 'well.db')
}

const real = (p: string): string | null => {
  try { return realpathSync(p) } catch { return null }
}
function resolveVault(root: string): { path: string; identity: string } | null {
  const vault = real(root)
  if (!vault) return null
  try {
    const st = statSync(vault, { bigint: true })
    return st.isDirectory() ? { path: vault, identity: `${st.dev}:${st.ino}` } : null
  } catch { return null }
}
const inside = (child: string, parent: string): boolean => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep)

export type WellDbCheck =
  | { ok: true; file: string; fileIdentity: string | null; vault: string; vaultIdentity: string }
  | { ok: false; reason: string; vaultUnavailable?: true }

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
  if (inside(w, v.path)) return { ok: false, reason: 'the well folder is inside the vault' }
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
  return { ok: true, file, fileIdentity, vault: v.path, vaultIdentity: v.identity }
}

// Contract for every reader of these tables (SlideWell's loadUsage, and TalkWeaver later): the rows
// are valid ONLY for the vault named by talk_usage_meta.vault_root. A reader must compare that value
// with the real path (symlinks resolved) of the vault it is showing, and ignore all rows when they
// differ. A scan for a vault that has since been switched away from can still commit (it may have
// been waiting on a lock); the tag is what keeps its snapshot from being shown for another vault.
const SCHEMA = `CREATE TABLE IF NOT EXISTS talk_image_use (
  image_id TEXT NOT NULL, talk_rel_path TEXT NOT NULL, talk_title TEXT NOT NULL,
  slide INTEGER NOT NULL DEFAULT 0, scanned_at TEXT NOT NULL,
  PRIMARY KEY (image_id, talk_rel_path, slide)
);
CREATE INDEX IF NOT EXISTS talk_image_use_talk ON talk_image_use (talk_rel_path);
CREATE TABLE IF NOT EXISTS talk_usage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`

const SKIP_DIRS = new Set(['_assets', 'cache', 'node_modules', '_SLIDE-VERSIONS'])
const isOutlineName = (n: string): boolean => /-outline\.md$/i.test(n)

/** Is this vault-relative path one a scan would treat as a talk outline? */
export function isTalkOutlinePath(rel: string): boolean {
  if (!rel || !isOutlineName(rel)) return false
  const parts = rel.split(/[\\/]/)
  return parts.every((p) => p !== '' && p !== '..' && !p.startsWith('.') && !(SKIP_DIRS.has(p) && p !== parts[parts.length - 1]))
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
  if (parts.some((p) => p.startsWith('.') || SKIP_DIRS.has(p))) return false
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
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(r, depth + 1) }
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

function blockedRead(poolKey: string, blocked: BlockedRead): ScanOutcome {
  const detail = 'folders' in blocked ? 'a folder in the vault could not be read' : 'a talk could not be read'
  return { status: 'kept', reason: 'read-failed', detail, poolState: { poolKey, blocked } }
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
 * A recovery check skips an unchanged published pool. After a read failure, it probes only
 * the blocked folders or outline before doing a fresh walk.
 * `isCurrent` lets the caller drop a result whose vault is no longer the current one; it is asked
 * again immediately before the write.
 */
export async function scanTalkUsage(
  root: string, vaultRoot: string, isCurrent: () => boolean = () => true, knownPool?: PoolCheckState
): Promise<ScanOutcome> {
  const vault = resolveVault(vaultRoot)?.path
  if (!vault) return { status: 'kept', reason: 'vault-unavailable' }
  const pool = readPool(vault)
  if (!pool) return { status: 'kept', reason: 'read-failed', detail: 'the image pool could not be read' }
  const poolKey = [...pool].sort().join(',')
  const blocked = knownPool?.blocked
  if (blocked?.vault === vault) {
    const stillBlocked = 'folders' in blocked
      ? blocked.folders.every((rel) => folderStillUnreadable(vault, rel))
      : outlineStillUnreadable(vault, blocked.outline)
    if (stillBlocked) return poolKey === knownPool?.poolKey ? { status: 'unchanged' } : blockedRead(poolKey, blocked)
  }
  const pendingWrite = knownPool?.write
  if (!blocked && !pendingWrite && poolKey === knownPool?.poolKey) return { status: 'unchanged' }
  let prepared = pendingWrite?.vault === vault && poolKey === knownPool?.poolKey &&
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
    if (!found.ok) return blockedRead(poolKey, { vault, folders: found.unreadableFolders })
    const rows: PreparedWrite['rows'] = []
    const images = new Set<string>()
    for (const rel of found.files) {
      const path = join(vault, rel)
      remember(path)
      let text: string
      try { text = readFileSync(path, 'utf8') } catch { return blockedRead(poolKey, { vault, outline: rel }) }
      // a talk's own assets/ copy counts as the pool image, but only when that image is in the pool
      const { title, refs } = extractTalkRefs(text, { pool })
      const t = title || basename(rel).replace(/-outline\.md$/i, '').replace(/-/g, ' ')
      for (const r of refs) { rows.push([r.id, rel, t, r.slide]); images.add(r.id) }
    }
    prepared = { vault, inputs, rows, summary: { talks: found.files.length, references: rows.length, images: images.size } }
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
  const meta: Array<[string, string]> = [['vault_root', vault], ['scanned_at', now], ['talks', String(summary.talks)], ['refs', String(rows.length)]]
  stmts.push(`INSERT INTO talk_usage_meta (key, value) VALUES ${meta.map(([k, v]) => `(${q(k)}, ${q(v)})`).join(', ')};`, 'COMMIT;')
  // checked last, with nothing awaited between these checks and the write
  if (!isCurrent() || real(vaultRoot) !== vault) return { status: 'kept', reason: 'superseded' }
  const db = checkWellDb(root, vault)
  if (!db.ok) return { status: 'kept', reason: 'db-refused', detail: db.reason }
  try {
    // one sqlite3 process, one connection, one transaction: readers see the old or the new snapshot, never a mix
    await runScript(db.file, stmts.join('\n'), 60000)
  } catch (e) {
    return {
      status: 'kept', reason: 'write-failed', detail: e instanceof Error ? e.message : String(e),
      ...(prepared.inputs && { poolState: { poolKey, write: prepared } })
    }
  }
  if (real(vaultRoot) !== vault) return { status: 'kept', reason: 'superseded' }
  return { status: 'ok', poolKey, summary }
}

/** Group table rows by image; one entry per talk (its earliest slide), talks in title order. */
export function groupUsage(rows: Array<{ image_id: string; talk_rel_path: string; talk_title: string; slide: number | string | null }>): UsageMap {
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

/** The stored snapshot, but only when its vault_root tag is `vaultRoot`'s real path (otherwise empty; see the reader contract at SCHEMA). */
export async function loadUsage(root: string, vaultRoot: string | null): Promise<UsageMap> {
  if (!existsSync(dbPath(root)) || !vaultRoot) return new Map()
  const v = real(vaultRoot)
  if (!v) return new Map()
  try {
    // one statement, so the tag check and the rows come from the same committed snapshot
    return groupUsage(await query(
      dbPath(root),
      "SELECT image_id, talk_rel_path, talk_title, slide FROM talk_image_use WHERE (SELECT value FROM talk_usage_meta WHERE key = 'vault_root') = ?",
      [v]
    ))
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
