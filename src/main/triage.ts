/**
 * Screenshot & video triage (ADR-0029). A Triage source is a folder SlideWell READS but never
 * owns (e.g. a OneDrive screenshots folder). Scanning hashes + OCRs every image/video into a
 * SEPARATE index (triage.db, not well.db) so it is searchable during triage — but nothing reaches
 * the curated library until it is INCLUDED, which promotes the file into the well via the normal
 * owned/enriched path. EXCLUDE remembers only the content hash; the original is left untouched.
 *
 * Decisions are keyed by hash (triage_decisions), so a later pass knows what was already decided
 * even if OneDrive moves/renames the file — lightweight and approximate, per ADR-0026. The scan
 * record (triage_fts) is keyed by source-relative path and skipped on re-scan when size+mtime match.
 */
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { query, run, safeFtsQuery } from './sqlite'
import { ingestScreenshot, ingestVideo, recordWellSource } from './well'
import { appKey, tallyTriageStates, planSelectedImport, type TriageCounts } from './triage-logic'
import { DatabaseSync } from 'node:sqlite'
import { pileOf, type ProposalLabel } from './review/piles'
import { hiddenIn } from './review/store'
import { groupTriageRows, type TriageLookAlikeGroup } from './look-alike/triage-groups'
import { GROUP_LIMIT } from './look-alike/merge-clusters'
import { ensureTriage, triageDb } from './triage-store'

export { downloadBackoffMs, scanTriageSource, type ScanListing, type ScanOptions } from './triage-scan'

/** Soft gate (ADR-0029): a video over this needs an explicit confirm before include. */
export const VIDEO_GATE_BYTES = 20 * 1024 * 1024

export interface TriageRow {
  source: string // absolute root of the source folder this file was found in
  taken_at: string // parsed from the file name ('' when the name carries no date)
  app: string
  window_title: string
  hash: string
  kind: string
  rel_path: string
  filename: string
  ext: string
  size: string
  mtime: string
  poster_rel: string
  offline: string
  ocr_text: string
  state: string
  well_id: string | null
  decided_at?: string | null
  // the sorter's proposal for this item, when it made one (review piles, ticket 08)
  proposal?: string | null
  proposed_at?: string | null
  throwaway_since?: string | null
}

const LIST_COLS =
  'triage_fts.source, triage_fts.taken_at, triage_fts.app, triage_fts.window_title, triage_fts.hash, triage_fts.kind, triage_fts.rel_path, triage_fts.filename, triage_fts.ext, triage_fts.size, triage_fts.mtime, triage_fts.poster_rel, triage_fts.offline, triage_fts.ocr_text, COALESCE(d.state, \'undecided\') AS state, d.well_id'

export type TriageSort = 'scanned' | 'date-desc' | 'date-asc'

export type TriageLookAlikeScope = {
  raw?: string
  state?: string
  sort?: TriageSort
  limit?: number
  offset?: number
  apps?: string[] | null
}

function readTriageRows(
  db: DatabaseSync,
  { raw = '', state = 'all', sort = 'scanned', limit = 150, offset = 0, apps }: TriageLookAlikeScope,
  now: number,
  imagesOnly = false
): TriageRow[] {
  // Older sorter tables lack the review columns.
  const withProposals = Boolean(db.prepare("SELECT 1 FROM pragma_table_info('sorter_proposals') WHERE name = 'throwaway_since'").get())
  const hidden = [...hiddenIn(db, now)]
  const conds = ["COALESCE(d.state, 'undecided') != 'emptied'"]
  const params: Array<string | number> = []
  if (imagesOnly) conds.push("triage_fts.kind = 'image'")
  if (hidden.length) {
    conds.push(`triage_fts.hash NOT IN (${hidden.map(() => '?').join(',')})`)
    params.push(...hidden)
  }
  if (state && state !== 'all') {
    conds.push("COALESCE(d.state, 'undecided') = ?")
    params.push(state.replace(/[^a-z]/g, ''))
  }
  if (apps?.length) {
    const wanted = new Set(apps.map(appKey))
    const known = db.prepare("SELECT DISTINCT COALESCE(app, '') AS app FROM triage_fts").all()
    const spellings = known.map((r) => String(r.app ?? '')).filter((a) => wanted.has(appKey(a)))
    if (!spellings.length) return []
    conds.push(`COALESCE(triage_fts.app, '') IN (${spellings.map(() => '?').join(',')})`)
    params.push(...spellings)
  }
  const matching = raw.trim().length >= 2
  if (matching) {
    conds.push('triage_fts MATCH ?')
    params.push(safeFtsQuery(raw))
  }
  const from = `triage_fts LEFT JOIN triage_decisions d ON d.hash = triage_fts.hash${withProposals ? ' LEFT JOIN sorter_proposals p ON p.hash = triage_fts.hash' : ''}`
  const cols = LIST_COLS + (withProposals ? ', d.decided_at, p.proposal, p.proposed_at, p.throwaway_since' : ', d.decided_at, NULL AS proposal, NULL AS proposed_at, NULL AS throwaway_since')
  const dateOrder = `CAST(triage_fts.mtime AS INTEGER) ${sort === 'date-asc' ? 'ASC' : 'DESC'}`
  const order = sort === 'date-asc' || sort === 'date-desc' ? dateOrder : matching ? 'rank' : 'triage_fts.scanned_at DESC'
  const tieBreak = imagesOnly ? ', triage_fts.rowid' : ''
  return db.prepare(`SELECT ${cols} FROM ${from} WHERE ${conds.join(' AND ')}
    ORDER BY ${order}${tieBreak} LIMIT ? OFFSET ?`).all(...params, limit, offset) as unknown as TriageRow[]
}

/** Browse/search the current index, omitting the Review Bin and emptied items. */
export async function listTriage(wellRoot: string, raw: string, state: string, sort: TriageSort = 'scanned', limit = 150, offset = 0, now = Date.now(), apps: string[] | null = null): Promise<TriageRow[]> {
  const file = triageDb(wellRoot)
  if (!existsSync(file)) return []
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=4000; BEGIN')
    return readTriageRows(db, { raw, state, sort, limit, offset, apps }, now)
  } finally {
    db.close()
  }
}

function readTriageLookAlikes(db: DatabaseSync, wellRoot: string, scope: TriageLookAlikeScope, now: number): TriageLookAlikeGroup[] {
  const limit = Math.min(GROUP_LIMIT, Math.trunc(scope.limit ?? 150))
  const offset = Math.max(0, Math.trunc(scope.offset ?? 0))
  if (!Number.isFinite(limit) || limit < 2 || !Number.isFinite(offset)) return []
  return groupTriageRows(wellRoot, readTriageRows(db, { ...scope, limit, offset }, now, true))
}

/** Bounded appearance suggestions over current, filtered image rows and stored embeddings. */
export function listTriageLookAlikes(wellRoot: string, scope: TriageLookAlikeScope = {}): TriageLookAlikeGroup[] {
  const file = triageDb(wellRoot)
  if (!existsSync(file)) return []
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=4000; BEGIN')
    return readTriageLookAlikes(db, wellRoot, scope, Date.now())
  } finally {
    db.close()
  }
}

export type TriageKeeperResult = { status: 'recorded' | 'stale' | 'conflict' }

/**
 * Stage only the keeper, leaving the alternatives' decisions untouched. Re-read the comparison
 * within the decision store's write lock so a scan or a decision cannot intervene between
 * the check and the insert. A stale result requires a fresh comparison.
 */
export function recordTriageKeeper(
  wellRoot: string,
  scope: TriageLookAlikeScope,
  token: string,
  keeperHash: string
): TriageKeeperResult {
  const file = triageDb(wellRoot)
  if (!existsSync(file)) return { status: 'stale' }
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout=4000; BEGIN IMMEDIATE')
    const now = Date.now()
    const group = readTriageLookAlikes(db, wellRoot, scope, now).find((g) => g.token === token)
    const keeper = group?.members.find((r) => r.hash === keeperHash)
    if (!group || !keeper) return { status: 'stale' }

    for (const row of group.members) {
      if (row.state === 'undecided') continue
      const compatible = row === keeper
        ? row.state === 'selected' || row.state === 'included'
        : row.state === 'excluded'
      if (!compatible) return { status: 'conflict' }
    }

    if (keeper.state === 'undecided') {
      db.prepare("INSERT INTO triage_decisions (hash, state, decided_at, well_id) VALUES (?, 'selected', ?, NULL)")
        .run(keeperHash, new Date(now).toISOString())
    }
    db.exec('COMMIT')
    return { status: 'recorded' }
  } finally {
    // SQLite rolls back an open transaction on close, including on an insert failure.
    db.close()
  }
}

export async function triageCounts(wellRoot: string): Promise<TriageCounts> {
  const db = triageDb(wellRoot)
  const empty: TriageCounts = { undecided: 0, selected: 0, included: 0, excluded: 0, total: 0 }
  if (!existsSync(db)) return empty
  const rows = await query<{ state: string; n: number; hashes: number }>(
    db,
    `SELECT COALESCE(d.state, 'undecided') AS state, COUNT(*) AS n, COUNT(DISTINCT triage_fts.hash) AS hashes
     FROM triage_fts LEFT JOIN triage_decisions d ON d.hash = triage_fts.hash
     WHERE COALESCE(d.state, 'undecided') != 'emptied' GROUP BY state`,
    []
  )
  return tallyTriageStates(rows)
}

/**
 * Apply a triage decision. select → stage the item (no ingest, no copy — promoted later by
 * importSelectedTriage); exclude → remember the hash only; reset → forget the decision.
 */
export async function setTriageDecision(
  _archiveRoot: string,
  wellRoot: string,
  _sourceRoot: string,
  hash: string,
  action: 'select' | 'exclude' | 'reset',
  _force = false
): Promise<{ state: string; refused?: string }> {
  await ensureTriage(wellRoot)
  const db = triageDb(wellRoot)
  // An 'emptied' marker (Empty Bin) is permanent: every write below is conditioned on it in SQL, so
  // neither reset nor a new decision can remove it, even if the item was emptied a moment ago.
  if (action === 'reset') {
    await run(db, "DELETE FROM triage_decisions WHERE hash = ? AND state != 'emptied'", [hash])
  } else {
    const state = action === 'exclude' ? 'excluded' : 'selected' // select = stage only; importSelectedTriage promotes
    await run(
      db,
      `INSERT INTO triage_decisions (hash, state, decided_at, well_id) VALUES (?, ?, ?, NULL)
       ON CONFLICT(hash) DO UPDATE SET state = excluded.state, decided_at = excluded.decided_at, well_id = NULL WHERE triage_decisions.state != 'emptied'`,
      [hash, state, new Date().toISOString()]
    )
  }
  const now = await query<{ state: string }>(db, 'SELECT state FROM triage_decisions WHERE hash = ?', [hash])
  if (now[0]?.state === 'emptied') return { state: 'emptied', refused: 'This screenshot was emptied from the Bin; it stays hidden for good and cannot be changed.' }
  return { state: now[0]?.state ?? 'undecided' }
}

export type TriageDecisionRow = { state: string; decidedAt: string | null; wellId: string | null }

/** His decision for one content hash, exactly as stored (null = undecided). */
export async function getTriageDecision(wellRoot: string, hash: string): Promise<TriageDecisionRow | null> {
  const db = triageDb(wellRoot)
  if (!existsSync(db)) return null
  await ensureTriage(wellRoot)
  const r = await query<{ state: string; decided_at: string | null; well_id: string | null }>(db, 'SELECT state, decided_at, well_id FROM triage_decisions WHERE hash = ?', [hash])
  return r[0] ? { state: r[0].state, decidedAt: r[0].decided_at ?? null, wellId: r[0].well_id ?? null } : null
}

const CLEAR_DECISION = "DELETE FROM triage_decisions WHERE hash = ? AND state != 'emptied'"
const WRITE_DECISION = `INSERT INTO triage_decisions (hash, state, decided_at, well_id) VALUES (?, ?, ?, ?)
  ON CONFLICT(hash) DO UPDATE SET state = excluded.state, decided_at = excluded.decided_at, well_id = excluded.well_id
  WHERE triage_decisions.state != 'emptied'`

/** Write one Review decision exactly; the same table serves the Triage panel. */
export async function putTriageDecision(wellRoot: string, hash: string, row: TriageDecisionRow | null): Promise<void> {
  await ensureTriage(wellRoot)
  const db = triageDb(wellRoot)
  if (row) {
    await run(db, WRITE_DECISION, [hash, row.state, row.decidedAt, row.wellId])
  } else {
    await run(db, CLEAR_DECISION, [hash])
  }
}

export type ReviewAnswerMark = { answer: string; answeredAt: string; picture: string | null }

/**
 * Write one Review decision and its sorter mark as a pair, in one transaction on this Well's triage.db: Review's act
 * writes the new pair, its Undo puts the saved pair back. Either both halves land or neither does. A screenshot with
 * the permanent 'emptied' marker is left exactly as it is and 'emptied' is returned; any other refusal throws.
 */
export function writeReviewAnswer(wellRoot: string, hash: string, decision: TriageDecisionRow | null, answer: ReviewAnswerMark | null): 'written' | 'emptied' {
  const db = new DatabaseSync(triageDb(wellRoot))
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
    try {
      if (db.prepare("SELECT 1 FROM triage_decisions WHERE hash = ? AND state = 'emptied'").get(hash)) {
        db.exec('ROLLBACK')
        return 'emptied'
      }
      if (decision) {
        db.prepare(WRITE_DECISION).run(hash, decision.state, decision.decidedAt, decision.wellId)
      } else {
        db.prepare(CLEAR_DECISION).run(hash)
      }
      db.prepare('UPDATE sorter_proposals SET answer = ?, answered_at = ?, answered_picture = ? WHERE hash = ?')
        .run(answer?.answer ?? null, answer?.answeredAt ?? null, answer?.picture ?? null, hash)
      db.exec('COMMIT')
      return 'written'
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } finally {
    db.close()
  }
}

/**
 * Set one scan row's `offline` flag (a cloud placeholder or not) to what the file is now, after Review asked the cloud
 * provider for it (review/download.ts). Only that flag of the rows at this path changes, and only when it differs; the
 * hash, the text read from the picture and every other column stay as the scan wrote them (a later scan of a changed
 * file rewrites the row as usual). Returns how many rows changed. No file is read or touched.
 */
export function setTriageOffline(wellRoot: string, source: string, relPath: string, offline: boolean, hash: string | null = null): number {
  const file = triageDb(wellRoot)
  if (!existsSync(file)) return 0
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout=5000;')
    const flag = offline ? '1' : '0'
    const r = db.prepare(`UPDATE triage_fts SET offline = ?
      WHERE source = ? AND rel_path = ? AND offline IS NOT ? AND (? IS NULL OR hash = ?)`)
      .run(flag, source, relPath, flag, hash, hash)
    return Number(r.changes)
  } finally {
    db.close()
  }
}

/** One Bin item as Empty Bin saw it: his decision at that moment (null = none). */
export type BinSnapshot = { hash: string; decision: TriageDecisionRow | null }

/**
 * Empty Bin's only write: the permanent 'emptied' marker, in one transaction. Each row is written
 * only if the item is still in the Bin at write time — his decision unchanged since the snapshot and
 * the 30-day clock (piles.ts) still run out. Anything that changed meanwhile (rescued, re-decided in
 * Triage) is left alone and reported. No file is touched; the well id is kept so a kept-then-binned
 * item's well record stays hidden rather than deleted.
 */
export function writeEmptiedMarkers(wellRoot: string, snapshot: BinSnapshot[], now: number): { emptied: string[]; changed: string[] } {
  const out = { emptied: [] as string[], changed: [] as string[] }
  if (!snapshot.length) return out
  const db = new DatabaseSync(triageDb(wellRoot))
  try {
    db.exec('PRAGMA busy_timeout=5000;')
    db.exec('CREATE TABLE IF NOT EXISTS triage_decisions (hash TEXT PRIMARY KEY, state TEXT NOT NULL, decided_at TEXT, well_id TEXT)')
    const hasSince = (db.prepare("SELECT name FROM pragma_table_info('sorter_proposals')").all() as Array<{ name: string }>).some((c) => c.name === 'throwaway_since')
    const getD = db.prepare('SELECT state, decided_at, well_id FROM triage_decisions WHERE hash = ?')
    const getP = db.prepare(`SELECT proposal, proposed_at, ${hasSince ? 'throwaway_since' : 'NULL AS throwaway_since'} FROM sorter_proposals WHERE hash = ?`)
    const put = db.prepare('INSERT OR REPLACE INTO triage_decisions (hash, state, decided_at, well_id) VALUES (?, ?, ?, ?)')
    const at = new Date(now).toISOString()
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const s of snapshot) {
        const d = getD.get(s.hash) as { state: string; decided_at: string | null; well_id: string | null } | undefined
        const was = s.decision
        const same = !d ? !was : Boolean(was) && d.state === was!.state && (d.decided_at ?? null) === was!.decidedAt && (d.well_id ?? null) === was!.wellId
        const p = getP.get(s.hash) as { proposal: ProposalLabel; proposed_at: string | null; throwaway_since: string | null } | undefined
        const stillBin =
          same && p && pileOf({ proposal: p.proposal, proposedAt: p.proposed_at, throwawaySince: p.throwaway_since, decision: d ? { state: d.state, decidedAt: d.decided_at } : null }, now).pile === 'bin'
        if (!stillBin) {
          out.changed.push(s.hash)
          continue
        }
        put.run(s.hash, 'emptied', at, d?.well_id ?? null)
        out.emptied.push(s.hash)
      }
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  } finally {
    db.close()
  }
  return out
}

/**
 * One Review answer as the rescue saw it (review/rescue.ts): his decision and the sorter-store answer
 * mark at that moment. `reset`: put this one back; false = only checked (kept-and-imported, emptied).
 */
export type AnswerSnapshot = { hash: string; decision: TriageDecisionRow; answer: { answer: string; answeredAt: string }; reset: boolean }

/**
 * Put Review answers back to undecided (review/rescue.ts), in one BEGIN IMMEDIATE transaction. First
 * every item of the confirmed set (`reset` or not) is read again; each must still have exactly the
 * decision (state, decided_at, well_id) and answer mark (answer, answered_at) of the snapshot. Any
 * difference: nothing is written and the differing items are named in `changed`. Otherwise, for each
 * `reset` item, the same two writes as Triage's reset (U) and Review's undo to "no answer": the
 * decision row is forgotten (never an 'emptied' one) and the answer mark is cleared, with the picture
 * recorded at answer time. No file and no well record is touched.
 * Only the snapshot's members are compared, not full-set equality: a Review answer added meanwhile is not looked
 * for. Safe because answer marks are written only by ReviewService, one call at a time, and rescue() rebuilds the
 * snapshot and compares the token inside that same queued call; this depends on rescue running inside the service
 * queue (rescue.ts refuses to run outside it).
 */
export function resetReviewAnswers(wellRoot: string, snapshot: AnswerSnapshot[]): { reset: string[]; changed: string[] } {
  if (!snapshot.length) return { reset: [], changed: [] }
  const db = new DatabaseSync(triageDb(wellRoot))
  try {
    db.exec('PRAGMA busy_timeout=5000;')
    const picCol = (db.prepare("SELECT 1 FROM pragma_table_info('sorter_proposals') WHERE name = 'answered_picture'").get() as unknown) !== undefined
    const getD = db.prepare('SELECT state, decided_at, well_id FROM triage_decisions WHERE hash = ?')
    const getA = db.prepare('SELECT answer, answered_at FROM sorter_proposals WHERE hash = ?')
    const forget = db.prepare("DELETE FROM triage_decisions WHERE hash = ? AND state != 'emptied'")
    const unanswer = db.prepare(picCol ? 'UPDATE sorter_proposals SET answer = NULL, answered_at = NULL, answered_picture = NULL WHERE hash = ?' : 'UPDATE sorter_proposals SET answer = NULL, answered_at = NULL WHERE hash = ?')
    const changed: string[] = []
    const targets: string[] = []
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const s of snapshot) {
        const d = getD.get(s.hash) as { state: string; decided_at: string | null; well_id: string | null } | undefined
        const a = getA.get(s.hash) as { answer: string | null; answered_at: string | null } | undefined
        const same =
          Boolean(d && a) &&
          d!.state === s.decision.state &&
          (d!.decided_at ?? null) === s.decision.decidedAt &&
          (d!.well_id ?? null) === s.decision.wellId &&
          a!.answer === s.answer.answer &&
          a!.answered_at === s.answer.answeredAt
        if (!same || (s.reset && d!.state === 'emptied')) changed.push(s.hash)
        else if (s.reset) targets.push(s.hash)
      }
      if (changed.length) {
        db.exec('ROLLBACK')
        return { reset: [], changed }
      }
      for (const h of targets) {
        forget.run(h)
        unanswer.run(h)
      }
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    return { reset: targets, changed: [] }
  } finally {
    db.close()
  }
}

export type PromoteResult = {
  imported: Array<{ hash: string; wellId: string; relPath: string; created: boolean }>
  skipped: number
  gated: number
}

/**
 * Promote staged (state='selected') items into the well — all of them, or only `onlyHashes`.
 * Offline/missing files are skipped; a video over the 20 MB gate is skipped unless its hash is in
 * forceHashes. Imported items move to state='included' with their new well id; the rest stay staged.
 */
export async function promoteTriageHashes(
  archiveRoot: string,
  wellRoot: string,
  sourceRoot: string,
  onlyHashes: string[] | null,
  forceHashes: string[] = [],
  onStep?: (done: number, total: number) => void
): Promise<PromoteResult> {
  await ensureTriage(wellRoot)
  const db = triageDb(wellRoot)
  if (onlyHashes && onlyHashes.length === 0) return { imported: [], skipped: 0, gated: 0 }
  const only = onlyHashes ? ` AND triage_fts.hash IN (${onlyHashes.map(() => '?').join(',')})` : ''
  // A decision can have more than one path. Choose a readable copy before importing
  // once per hash, including when another copy is still at an unavailable former path.
  const staged = await query<{ hash: string; kind: string; rel_path: string; offline: string; source: string; content_hash: string | null; decided_at: string | null }>(
    db,
    `SELECT triage_fts.hash AS hash, triage_fts.kind AS kind, triage_fts.rel_path AS rel_path, triage_fts.offline AS offline, triage_fts.source AS source, m.content_hash, d.decided_at
     FROM triage_fts JOIN triage_decisions d ON d.hash = triage_fts.hash
     LEFT JOIN triage_relocation_observations m ON m.triage_rowid = triage_fts.rowid
       AND m.hash = triage_fts.hash AND m.scanned_at = triage_fts.scanned_at
     WHERE d.state = 'selected'${only}`,
    onlyHashes ?? []
  )
  const copies = new Map<string, { hash: string; kind: string; offline: boolean; missing: boolean; sizeBytes: number; abs: string; contentHash: string | null; decidedAt: string | null }>()
  for (const s of staged) {
    const root = s.source || sourceRoot
    const abs = root ? join(root, s.rel_path) : ''
    let size: number | undefined
    try {
      if (abs) size = statSync(abs, { throwIfNoEntry: false })?.size
    } catch {
      console.error(`[triage] import failed for ${abs} — could not read the file; left staged`)
    }
    const missing = size === undefined
    const sizeBytes = size ?? 0
    // offline = OneDrive online-only placeholder (stored as '1' at scan time). It can't be ingested
    // (no local bytes), so it is skipped — a keyboard-select bypasses the card's offline-disabled button.
    const offline = s.offline === '1'
    const existing = copies.get(s.hash)
    if (!existing || ((existing.missing || existing.offline) && !missing && !offline)) {
      copies.set(s.hash, { hash: s.hash, kind: s.kind, offline, missing, sizeBytes, abs, contentHash: s.content_hash, decidedAt: s.decided_at })
    }
  }
  const plan = planSelectedImport([...copies.values()], forceHashes, VIDEO_GATE_BYTES)
  const imported: PromoteResult['imported'] = []
  let failed = 0
  let handled = 0
  onStep?.(0, plan.toImport.length)
  for (const hash of plan.toImport) {
    const row = copies.get(hash)
    if (!row) continue
    try {
      const res = row.kind === 'video' ? await ingestVideo(archiveRoot, wellRoot, row.abs) : await ingestScreenshot(archiveRoot, wellRoot, row.abs, 'screenshot')
      if (res?.id) {
        // A former placeholder may have a verified content hash under its retained decision key.
        // Compare the bytes ingest read to that verified hash, just as for an ordinary scan.
        const matches = res.sourceHash === (row.contentHash ?? hash)
        if (matches) await recordWellSource(wellRoot, res.id, hash)
        else console.error(`[triage] ${row.abs}: scanned as ${hash} but imported as ${res.sourceHash || 'unknown'} — the file changed since its scan; not linked to the old hash`)
        // Only finish the selection this import started from. An exclude,
        // reset, or new selection made while ingest was awaiting I/O wins.
        const store = new DatabaseSync(db)
        let promoted: boolean
        try {
          store.exec('PRAGMA busy_timeout=4000;')
          promoted = Boolean(store.prepare(
            `UPDATE triage_decisions SET state = 'included', decided_at = ?, well_id = ?
             WHERE hash = ? AND state = 'selected' AND decided_at IS ? RETURNING hash`
          ).get(new Date().toISOString(), matches ? res.id : null, hash, row.decidedAt))
        } finally {
          store.close()
        }
        if (promoted) imported.push({ hash, wellId: res.id, relPath: res.relPath, created: res.created })
        else failed++
      } else {
        console.error(`[triage] import failed for ${row.abs} — ingest returned no id; left staged`)
        failed++
      }
    } catch {
      console.error(`[triage] import failed for ${row.abs} — the copy or index could not be saved`)
      failed++
    }
    onStep?.(++handled, plan.toImport.length)
  }
  return { imported, skipped: plan.skipped.length + failed, gated: plan.gated.length }
}

/**
 * Promote every staged (state='selected') item into the well (the Triage panel's Import). Idempotent:
 * a second run finds nothing still 'selected'.
 */
export async function importSelectedTriage(
  archiveRoot: string,
  wellRoot: string,
  sourceRoot: string,
  forceHashes: string[] = [],
  onStep?: (done: number, total: number) => void
): Promise<{ imported: number; skipped: number; gated: number }> {
  const r = await promoteTriageHashes(archiveRoot, wellRoot, sourceRoot, null, forceHashes, onStep)
  return { imported: r.imported.length, skipped: r.skipped, gated: r.gated }
}
