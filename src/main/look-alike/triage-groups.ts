import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readStoredVector, STORE_FILE, triageImageId } from '../picture-search/vector-store'
import type { TriageRow } from '../triage'
import { groupLookAlikes, type LookAlikeItem, type Tier } from './groups'

export type TriageLookAlikeGroup = { tier: Tier; members: TriageRow[] }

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
    for (const row of rows) {
      if (byHash.has(row.hash)) continue
      byHash.set(row.hash, row)
      const stored = readStoredVector(db, triageImageId(row.hash))
      if (stored?.kind === 'triage' && stored.vector.length === 768 && stored.vector.every(Number.isFinite)) {
        items.push({ id: row.hash, vector: stored.vector })
      }
    }
    // Triage has no persisted dHash. Apply Search's no-hash tier without fetching any image.
    return groupLookAlikes(items).groups.flatMap(({ ids, tier }) =>
      tier ? [{ tier, members: ids.map((id) => byHash.get(id)!) }] : []
    )
  } finally {
    db.close()
  }
}
