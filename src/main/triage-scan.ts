import { createHash } from 'node:crypto'
import { constants as fsc, existsSync, lstatSync, promises as fsp, statSync } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { join, relative, extname, basename, dirname } from 'node:path'
import { query, run, runScript, sqlString } from './sqlite'
import { ocrImage, makePoster } from './well'
import { parseScreenshotName, type NameTemplate } from './screenshot-name'
import { downloadOnlineOnly as downloadInChild, downloadWithDeadline, openDownloaded, type DownloadOptions, type FileIdentity } from './online-only'
import { walk, walkAsync } from './scan-walk'
import { ensureTriage, postersDir, triageDb } from './triage-store'

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'heic', 'heif', 'tiff', 'tif', 'bmp'])
const VIDEO_EXT = new Set(['mp4', 'mov', 'm4v', 'webm', 'avi', 'mkv'])
const CAPTURE_SETTLE_MS = 2000

/** Wait after the n-th failed download of one file: 10 min, doubling, at most a day. */
export function downloadBackoffMs(failures: number): number {
  return failures <= 0 ? 0 : Math.min(10 * 60_000 * 2 ** (failures - 1), 24 * 3_600_000)
}

// Content hash of a file, or null if the read stalls (e.g. a OneDrive placeholder that slipped past
// the blocks===0 check and is silently downloading). The timeout keeps one bad file from freezing
// the whole scan — the caller degrades a null to a "not downloaded" row. A path is opened with
// O_NOFOLLOW|O_NONBLOCK and read only if fstat shows a regular file; a downloaded file is passed as
// the descriptor openDownloaded checked, so it is never reopened by path. The handle is closed here.
async function hashFile(file: string | FileHandle, sourceCurrent: () => boolean): Promise<string | null> {
  let fh: FileHandle
  if (typeof file === 'string') {
    try {
      fh = await fsp.open(file, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK)
    } catch {
      return null
    }
    const st = await fh.stat().catch(() => null)
    if (!st?.isFile()) {
      await fh.close().catch(() => undefined)
      return null
    }
  } else fh = file
  if (!sourceCurrent()) {
    await fh.close().catch(() => undefined)
    return null
  }
  return new Promise((resolve) => {
    const h = createHash('sha256')
    const s = fh.createReadStream({ start: 0, autoClose: true })
    const done = (v: string | null): void => {
      clearTimeout(t)
      s.destroy()
      resolve(v)
    }
    const t = setTimeout(() => done(null), 15_000)
    s.on('data', (d) => h.update(d))
    s.on('end', () => done(h.digest('hex').slice(0, 12)))
    s.on('error', () => done(null))
  })
}

interface ScanRow {
  rowid: number
  hash: string
  source: string
  rel_path: string
  size: string
  mtime: string
  offline: string
  scanned_at: string
  content_hash: string | null
}

interface ScanItem {
  abs: string
  rel: string
  kind: 'image' | 'video'
  ext: string
  size: number
  mtime: number
  offline: boolean
}

export interface ScanListing {
  fingerprint?: string
}

type CaptureUpdate = {
  file: ScanItem
  row: ScanRow
  offline: boolean
  contentHash: string | null
  enrichment?: { ocr: string; posterRel: string }
}

function queueCandidate(index: Map<string, ScanRow[]>, key: string, row: ScanRow): void {
  const candidates = index.get(key)
  if (candidates) candidates.push(row)
  else index.set(key, [row])
}

function relocationMatcher(prior: ScanRow[], previousSources: readonly string[]) {
  const priority = new Map(previousSources.map((path, index) => [path, index]))
  const earlier = prior.filter((row) => priority.has(row.source))
    .sort((left, right) => priority.get(left.source)! - priority.get(right.source)! || left.rowid - right.rowid)
  const metadata = new Map<string, ScanRow[]>()
  const hashes = new Map<string, ScanRow[]>()
  const claimed = new Set<number>()
  for (const row of earlier) {
    queueCandidate(metadata, JSON.stringify([row.rel_path, row.size, row.mtime]), row)
    queueCandidate(hashes, row.content_hash ?? row.hash, row)
  }
  function claim(candidates: ScanRow[] | undefined, rel: string): ScanRow | undefined {
    const row = candidates?.find((r) => r.rel_path === rel && !claimed.has(r.rowid))
      ?? candidates?.find((r) => !claimed.has(r.rowid))
    if (row) claimed.add(row.rowid)
    return row
  }
  return {
    hasCandidates: () => claimed.size < earlier.length,
    byMetadata: (f: ScanItem) => claim(metadata.get(JSON.stringify([f.rel, String(f.size), String(f.mtime)])), f.rel),
    byHash: (hash: string, rel: string) => claim(hashes.get(hash), rel)
  }
}

async function applyCaptureUpdates(db: string, sourceRoot: string, updates: CaptureUpdate[], sourceCurrent: () => boolean): Promise<boolean> {
  const statements: string[] = []
  for (const { file, row, offline, contentHash, enrichment } of updates) {
    let st
    try {
      st = lstatSync(file.abs, { throwIfNoEntry: false })
    } catch {
      continue
    }
    if (!st?.isFile() || st.size !== file.size || Math.round(st.mtimeMs) !== file.mtime) continue
    if ((st.size > 0 && st.blocks === 0) !== file.offline) continue
    const actualHash = contentHash && contentHash !== row.hash ? sqlString(contentHash) : 'NULL'
    const enrichedFields = enrichment
      ? `, ocr_text = ${sqlString(enrichment.ocr)}, poster_rel = ${sqlString(enrichment.posterRel)}`
      : ''
    statements.push(
      `UPDATE triage_fts SET source = ${sqlString(sourceRoot)}, rel_path = ${sqlString(file.rel)},
         filename = ${sqlString(basename(file.rel))}, ext = ${sqlString(file.ext)}, offline = '${offline ? '1' : '0'}'${enrichedFields}
         WHERE rowid = ${row.rowid} AND source = ${sqlString(row.source)} AND rel_path = ${sqlString(row.rel_path)}
         AND hash = ${sqlString(row.hash)} AND scanned_at = ${sqlString(row.scanned_at)};`,
      `INSERT INTO triage_relocation_observations (triage_rowid, hash, scanned_at, size, mtime, content_hash)
         SELECT ${row.rowid}, ${sqlString(row.hash)}, ${sqlString(row.scanned_at)}, '${file.size}', '${file.mtime}', ${actualHash}
         WHERE changes() = 1
         ON CONFLICT(triage_rowid) DO UPDATE SET hash = excluded.hash, scanned_at = excluded.scanned_at,
         size = excluded.size, mtime = excluded.mtime, content_hash = excluded.content_hash;`
    )
  }
  if (statements.length) {
    // The well may be reached through a directory alias, such as macOS's /tmp.
    // Resolve its directory and keep runScript's no-follow check on the database file.
    const directory = await fsp.realpath(dirname(db))
    if (!sourceCurrent()) return false
    await runScript(join(directory, basename(db)), ['BEGIN IMMEDIATE;', ...statements, 'COMMIT;'].join('\n'), 60_000)
  }
  return statements.length === updates.length * 2
}

interface ScanResult {
  indexed: number
  total: number
  offline: number
  skipped?: true
}

/** How one source is scanned. `namedOnly` = only files whose names parse as screenshots, top level only (the Desktop). */
export interface ScanOptions {
  namedOnly?: boolean
  /** The last listing successfully scanned for this configured source. */
  listing?: ScanListing
  /** Former paths of this capture folder. Their matching rows remain the original records. */
  previousSources?: readonly string[]
  /** The safety net can stop after enumerating unchanged files. */
  onlyChanged?: boolean
  /** Check the captured source authority at queue entry and while the scan is active. */
  canStart?: () => boolean
  /** A queued safety-net scan may outlive its source configuration. */
  isCurrent?: () => boolean
  /** CleanShot's own name template (cleanshot-folder.ts): Desktop names, date, app and window. */
  nameTemplate?: NameTemplate | null
  /**
   * Download authority (ticket 15): the canonical folder this source may download online-only files in
   * (online-only.ts captureDownloadRoot: the Desktop or CleanShot's export folder, never the primary
   * Triage folder). Null/absent = never download. One file at a time, out of process, with a per-file
   * timeout. A failed file does not stop later ones; downloading ends for this scan after
   * `downloadFailLimit` failures in a row, after `downloadBudgetMs` spent downloading, or on `signal`.
   * Newest files are tried first, except files in backoff: each failure is recorded per file and the
   * file is skipped until downloadBackoffMs(failures) has passed, so files that never download cannot
   * starve healthy ones from scan to scan.
   */
  downloadRoot?: string | null
  /**
   * Canonical primary Triage folder when this source is another one (ticket 15): its subtree is never
   * walked nor downloaded in, even when nested inside this source or its download root.
   */
  excludeDir?: string | null
  /** Test seam: the clock for the per-file backoff. */
  now?: () => number
  downloadTimeoutMs?: number // default 60 s
  downloadFailLimit?: number // default 3
  downloadBudgetMs?: number // default 10 min
  /** Owned by the caller: aborting it (app quit, backlog Stop) kills the active download and ends downloading. */
  signal?: AbortSignal
  /** Test seam: the downloader (default: online-only.ts, a killable child process). */
  download?: (path: string, opts: DownloadOptions) => Promise<void>
}

// Scans share one index and its schema migration, so they run one at a time (watcher + manual Scan).
let scanChain: Promise<unknown> = Promise.resolve()

/**
 * Recursively scan a Triage source in two phases so the UI gets continuous feedback (ADR-0029):
 *
 *  - Phase 0 (fast): walk + stat every media file. `stat` never hydrates OneDrive placeholders, so
 *    this completes even on a folder that is mostly online-only. Emits a running "found N" count.
 *  - Phase 1 (incremental): for each new/changed file, hash + OCR it and write its row, emitting
 *    `processed i/N` per file so the caller can show progress and re-list as rows land.
 *
 * OneDrive **online-only placeholders** (size > 0 but zero allocated blocks) are indexed from their
 * stat alone and NEVER read — reading would force a slow download (the "stuck on nothing" symptom).
 * They are flagged `offline` so the UI can show them as "not downloaded" and skip their thumbnails.
 * Exception (ticket 15): a source scanned with a `downloadRoot` (Desktop, CleanShot's folder) has
 * its online-only files downloaded first, one at a time, out of process and with a timeout; earlier
 * "not downloaded" rows of such a source are tried again.
 */
export function scanTriageSource(
  archiveRoot: string,
  wellRoot: string,
  sourceRoot: string,
  onProgress?: (msg: string) => void,
  opts: ScanOptions = {}
): Promise<ScanResult> {
  const next = scanChain.then(() => scanTriageSourceNow(archiveRoot, wellRoot, sourceRoot, onProgress, opts))
  scanChain = next.catch(() => undefined)
  return next
}

async function scanTriageSourceNow(
  archiveRoot: string,
  wellRoot: string,
  sourceRoot: string,
  onProgress: ((msg: string) => void) | undefined,
  opts: ScanOptions
): Promise<ScanResult> {
  const skipped = { indexed: 0, total: 0, offline: 0, skipped: true } as const
  const sourceCurrent = opts.canStart ?? (() => true)
  if (!sourceCurrent() || opts.isCurrent?.() === false) return skipped
  if (!existsSync(sourceRoot)) return { indexed: 0, total: 0, offline: 0 }
  const excludeDir = opts.excludeDir ?? null
  const db = triageDb(wellRoot)

  // Phase 0 — enumerate (stat only). The primary Triage subtree is never entered from another source.
  const settledBefore = Date.now() - CAPTURE_SETTLE_MS
  const walked: string[] = []
  if (opts.onlyChanged) {
    for await (const { abs } of walkAsync(sourceRoot, !opts.namedOnly, excludeDir)) {
      if (!sourceCurrent()) return skipped
      walked.push(abs)
    }
  } else {
    for (const { abs } of walk(sourceRoot, !opts.namedOnly, excludeDir)) walked.push(abs)
  }
  // lower-case names per folder: a trailing " 2" is a duplicate counter only when the plain name is there too
  const siblings = new Map<string, Set<string>>()
  for (const abs of walked) {
    const d = dirname(abs)
    if (!siblings.has(d)) siblings.set(d, new Set())
    siblings.get(d)!.add(basename(abs).toLowerCase())
  }
  const parseName = (abs: string): ReturnType<typeof parseScreenshotName> => parseScreenshotName(basename(abs), opts.nameTemplate, { siblings: siblings.get(dirname(abs)) })
  const files: ScanItem[] = []
  for (const abs of walked) {
    const ext = extname(abs).slice(1).toLowerCase()
    const kind = VIDEO_EXT.has(ext) ? 'video' : IMAGE_EXT.has(ext) ? 'image' : null
    if (!kind) continue
    if (opts.namedOnly && !parseName(abs)) continue
    if (opts.onlyChanged && !sourceCurrent()) return skipped
    try {
      const st = opts.onlyChanged ? await fsp.stat(abs) : statSync(abs)
      if (opts.onlyChanged && st.mtimeMs > settledBefore) continue
      files.push({ abs, rel: relative(sourceRoot, abs), kind, ext, size: st.size, mtime: Math.round(st.mtimeMs), offline: st.size > 0 && st.blocks === 0 })
    } catch {
      continue
    }
    if (!opts.onlyChanged && files.length % 200 === 0) onProgress?.(`found ${files.length} media files…`)
  }
  if (!sourceCurrent() || opts.isCurrent?.() === false) return skipped
  // Record what this scan saw before reading any bytes. Files that arrive during the scan
  // will change the next listing, even if the watcher misses their events.
  const listing = opts.listing
  const fingerprint = listing && createHash('sha256').update(JSON.stringify([
    wellRoot,
    files.map((f) => JSON.stringify([f.rel, f.size, f.mtime, f.offline])).sort()
  ])).digest('hex')
  if (opts.onlyChanged && listing && listing.fingerprint === fingerprint && existsSync(db)) return skipped

  onProgress?.(`found ${files.length} media files — reading…`)
  if (!sourceCurrent()) return skipped
  await ensureTriage(wellRoot)
  // The row's original mtime remains its capture date. The observation supplies the
  // metadata of the file at its current location, including across process restarts.
  const prior = await query<ScanRow>(db, `SELECT t.rowid, t.hash, t.source, t.rel_path, t.scanned_at, t.offline,
    COALESCE(m.size, t.size) AS size, COALESCE(m.mtime, t.mtime) AS mtime, m.content_hash
    FROM triage_fts t LEFT JOIN triage_relocation_observations m
      ON m.triage_rowid = t.rowid AND m.hash = t.hash AND m.scanned_at = t.scanned_at`, [])
  const previousSources = (opts.previousSources ?? []).filter((path) => path !== sourceRoot)
  const matcher = previousSources.length ? relocationMatcher(prior, previousSources) : null
  const seen = new Map(prior.map((r) => [`${r.source}\0${r.rel_path}`, r]))
  const downloadRoot = opts.downloadRoot ?? null
  let downloads = Boolean(downloadRoot) // ends for this scan on Stop, the failure limit or the time budget
  let failuresInARow = 0
  const failLimit = opts.downloadFailLimit ?? 3
  let downloadMs = 0
  const download = opts.download ?? downloadInChild
  const now = opts.now ?? Date.now
  const backoff = new Map(
    (await query<{ rel_path: string; sig: string; failures: string; last_attempt: string }>(db, 'SELECT rel_path, sig, failures, last_attempt FROM download_backoff WHERE source = ?', [sourceRoot])).map((r) => [
      r.rel_path,
      { sig: r.sig, failures: Number(r.failures), last: Number(r.last_attempt) }
    ])
  )
  const inBackoff = (rel: string, sig: string): boolean => {
    const b = backoff.get(rel)
    return Boolean(b && b.sig === sig && now() - b.last < downloadBackoffMs(b.failures))
  }
  const recordFailure = async (rel: string, sig: string): Promise<void> => {
    const b = backoff.get(rel)
    const failures = b && b.sig === sig ? b.failures + 1 : 1
    backoff.set(rel, { sig, failures, last: now() })
    await run(db, 'INSERT OR REPLACE INTO download_backoff (source, rel_path, sig, failures, last_attempt) VALUES (?, ?, ?, ?, ?)', [sourceRoot, rel, sig, failures, now()])
  }
  const clearFailures = async (rel: string): Promise<void> => {
    if (backoff.delete(rel)) await run(db, 'DELETE FROM download_backoff WHERE source = ? AND rel_path = ?', [sourceRoot, rel])
  }

  // Download order, fair across scans: files with no recorded failure first (newest first), then files
  // that failed before, the one waiting longest (oldest last attempt) first. A few files that never
  // download therefore cannot use up every scan's failure limit ahead of an older healthy file.
  const lastFailure = (f: ScanItem): number | null => {
    const b = f.offline ? backoff.get(f.rel) : undefined
    return b && b.sig === `${f.size}:${f.mtime}` ? b.last : null
  }
  const failedAt = new Map(files.map((f) => [f, lastFailure(f)]))
  files.sort((a, b) => {
    const la = failedAt.get(a) ?? null
    const lb = failedAt.get(b) ?? null
    if (la === null && lb !== null) return -1
    if (la !== null && lb === null) return 1
    if (la !== null && lb !== null && la !== lb) return la - lb
    return b.mtime - a.mtime || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0) // newest first
  })

  // Claim matching paths before trying bytes, so a renamed duplicate cannot take the
  // existing row of a file that still has its original relative path.
  const metadataMoves = new Map<ScanItem, ScanRow>()
  if (matcher) for (const f of files) {
    if (seen.has(`${sourceRoot}\0${f.rel}`)) continue
    const row = matcher.byMetadata(f)
    if (row) metadataMoves.set(f, row)
  }
  const updates: CaptureUpdate[] = []

  // Phase 1 — process new/changed files one at a time, committing + reporting per file.
  let indexed = 0
  let offlineN = 0
  let i = 0
  for (const f of files) {
    if (!sourceCurrent()) return skipped
    i++
    const sig = `${f.size}:${f.mtime}`
    const key = `${sourceRoot}\0${f.rel}`
    const previous = seen.get(key)
    const sameMetadata = previous && `${previous.size}:${previous.mtime}` === sig
    const placeholder = sameMetadata && previous.hash.startsWith('p:') ? previous : undefined
    // Review can mark a file as local before the scanner has read its bytes.
    const availableNow = placeholder && !f.offline && (placeholder.offline === '1' || !placeholder.content_hash)
    const backingOff = f.offline && inBackoff(f.rel, sig)
    if (sameMetadata && !availableNow && !(downloads && previous.offline === '1' && !backingOff)) {
      if (f.offline) offlineN++
      continue
    }
    let row = metadataMoves.get(f)
    let contents: string | null | undefined
    if (!f.offline && !row && !previous && matcher?.hasCandidates()) {
      contents = await hashFile(f.abs, sourceCurrent)
      if (!sourceCurrent()) return skipped
      if (contents) row = matcher.byHash(contents, f.rel)
    }
    if (row) {
      // Rows first seen as placeholders retain their decision key. Verify any bytes
      // now available so a later import can safely link that decision to its copy.
      if (!f.offline && row.hash.startsWith('p:') && !row.content_hash && contents === undefined) {
        contents = await hashFile(f.abs, sourceCurrent)
        if (!sourceCurrent()) return skipped
      }
      const offline = f.offline || contents === null
      if (offline) offlineN++
      updates.push({ file: f, row, offline, contentHash: contents ?? row.content_hash })
      continue
    }
    let downloaded: FileHandle | null = null // the checked descriptor of a file downloaded just now
    if (f.offline && downloads && downloadRoot && !backingOff) {
      if (opts.signal?.aborted || downloadMs >= (opts.downloadBudgetMs ?? 600_000)) downloads = false
      else {
        const t0 = Date.now()
        let failed = false
        try {
          onProgress?.(`downloading ${basename(f.abs)}…`)
          if (!sourceCurrent()) return skipped
          const before = lstatSync(f.abs, { bigint: true }) // the very path, never through a link
          if (!before.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'ENOTREG' })
          const identity: FileIdentity = { dev: before.dev, ino: before.ino }
          const where = { root: downloadRoot, exclude: excludeDir }
          await downloadWithDeadline(f.abs, download, { timeoutMs: opts.downloadTimeoutMs ?? 60_000, signal: opts.signal, identity, ...where })
          if (!sourceCurrent()) return skipped
          // read afterwards only through a descriptor checked to be that same file, still inside the root
          downloaded = await openDownloaded(f.abs, { identity, ...where })
          if (sourceCurrent()) {
            f.offline = false
            failuresInARow = 0
            await clearFailures(f.rel)
          }
        } catch (e) {
          if ((e as NodeJS.ErrnoException)?.code === 'ABORT_ERR') downloads = false
          else failed = true // this file stays "not downloaded"; later files are still tried
        }
        // A completed or refused download can outlive its source. Drop that result
        // before opening another file or changing this source's backoff or Triage rows.
        if (!sourceCurrent()) {
          await downloaded?.close().catch(() => undefined)
          return skipped
        }
        if (failed) {
          failuresInARow++
          await recordFailure(f.rel, sig)
        }
        downloadMs += Date.now() - t0
        if (failuresInARow >= failLimit) downloads = false // offline: do not wait on every file in turn
      }
    }
    const pathId = (): string => 'p:' + createHash('sha256').update(`${f.rel}:${sig}`).digest('hex').slice(0, 11)
    const contentHash = f.offline ? null : (contents !== undefined ? contents : await hashFile(downloaded ?? f.abs, sourceCurrent))
    if (!sourceCurrent()) return skipped
    // Keep the decision key for the same placeholder. Once bytes have been verified,
    // a different hash is a replacement even when the filesystem metadata matches.
    const retained = placeholder && (!contentHash || !placeholder.content_hash || placeholder.content_hash === contentHash)
      ? placeholder
      : undefined
    const hash = retained?.hash ?? contentHash ?? pathId()
    if (!contentHash) offlineN++
    let ocr = ''
    let posterRel = ''
    if (contentHash) {
      if (f.kind === 'video') {
        const posterAbs = join(postersDir(wellRoot), `${hash}.jpg`)
        if (existsSync(posterAbs) || (await makePoster(f.abs, posterAbs))) {
          if (!sourceCurrent()) return skipped
          posterRel = relative(wellRoot, posterAbs)
          ocr = await ocrImage(archiveRoot, posterAbs)
        }
      } else {
        ocr = await ocrImage(archiveRoot, f.abs)
      }
      if (!sourceCurrent()) return skipped
      indexed++
    }
    if (retained) {
      updates.push({
        file: f, row: retained, offline: !contentHash,
        contentHash: contentHash ?? retained.content_hash,
        enrichment: contentHash ? { ocr, posterRel } : undefined
      })
    } else {
      const name = f.abs.split('/').pop() || f.rel
      const parsed = parseName(f.abs)
      const rel = sqlString(f.rel)
      const source = sqlString(sourceRoot)
      const values = [hash, f.kind, f.rel, name, f.ext, String(f.size), String(f.mtime), posterRel,
        contentHash ? '0' : '1', ocr, new Date().toISOString(), sourceRoot, parsed?.takenAt ?? '',
        parsed?.app ?? '', parsed?.window ?? ''].map(sqlString)
      const directory = await fsp.realpath(dirname(db))
      if (!sourceCurrent()) return skipped
      await runScript(join(directory, basename(db)), `
        BEGIN IMMEDIATE;
        DELETE FROM triage_relocation_observations WHERE triage_rowid IN
          (SELECT rowid FROM triage_fts WHERE rel_path = ${rel} AND source = ${source});
        DELETE FROM triage_fts WHERE rel_path = ${rel} AND source = ${source};
        INSERT INTO triage_fts (hash, kind, rel_path, filename, ext, size, mtime, poster_rel, offline, ocr_text, scanned_at, source, taken_at, app, window_title)
          VALUES (${values.join(', ')});
        COMMIT;
      `, 60_000)
    }
    if (i % 3 === 0 || i === files.length) onProgress?.(`processed ${i}/${files.length} · ${indexed} read · ${offlineN} not downloaded`)
  }
  if (!sourceCurrent() || (updates.length && opts.isCurrent?.() === false)) return skipped
  const applied = await applyCaptureUpdates(db, sourceRoot, updates, sourceCurrent)
  if (!sourceCurrent()) return skipped
  if (listing) listing.fingerprint = applied ? fingerprint : undefined
  onProgress?.(`done — ${indexed} read, ${offlineN} not downloaded, ${files.length} total`)
  return { indexed, total: files.length, offline: offlineN }
}
