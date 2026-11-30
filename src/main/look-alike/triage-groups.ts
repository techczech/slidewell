import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readStoredVector, STORE_FILE, triageImageId } from '../picture-search/vector-store'
import type { TriageRow } from '../triage'
import { groupLookAlikes, type LookAlikeItem, type Tier } from './groups'

export type TriageLookAlikeGroup = { tier: Tier; members: TriageRow[]; token: string }

function groupToken(tier: Tier, members: TriageRow[], vectors: Map<string, Float32Array>): string {
  const token = createHash('sha256')
  token.update(JSON.stringify([tier, members.map((r) => [
    r.hash, r.source, r.rel_path, r.size, r.mtime, r.offline, r.state, r.decided_at, r.well_id
  ])]))
  for (const { hash } of members) {
    const v = vectors.get(hash)!
    token.update(Buffer.from(v.buffer, v.byteOffset, v.byteLength))
  }
  return token.digest('hex')
}

/** Group one bounded page of current image rows using only the on-disk picture index. */
export function groupTriageRows(wellRoot: string, rows: TriageRow[]): TriageLookAlikeGroup[] {
  const file = join(wellRoot, STORE_FILE)
  if (rows.length < 2 || !existsSync(file)) return []
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=4000; BEGIN')
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'vectors'").get()) return []
    // A content hash has one Triage decision even when it appears at several paths.
    const byHash = new Map<string, TriageRow>()
    const items: LookAlikeItem[] = []
    const vectors = new Map<string, Float32Array>()
    for (const row of rows) {
      if (byHash.has(row.hash)) continue
      byHash.set(row.hash, row)
      const stored = readStoredVector(db, triageImageId(row.hash))
      if (stored?.kind === 'triage' && stored.vector.length === 768 && stored.vector.every(Number.isFinite)) {
        items.push({ id: row.hash, vector: stored.vector })
        vectors.set(row.hash, stored.vector)
      }
    }
    // Triage has no persisted dHash. Apply Search's no-hash tier without fetching any image.
    return groupLookAlikes(items).groups.flatMap(({ ids, tier }) => {
      if (!tier) return []
      const members = ids.map((id) => byHash.get(id)!)
      return [{ tier, members, token: groupToken(tier, members, vectors) }]
    })
  } finally {
    db.close()
  }
}
