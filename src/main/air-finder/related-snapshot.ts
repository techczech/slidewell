import type { DatabaseSync } from 'node:sqlite'
import { SEARCH_KINDS } from '../picture-search/engine'
import { readStoredVector, readStoredVectors, storedVectorAtRowId, type OrderedVector } from '../picture-search/vector-store'

type Change = { old_rowid: bigint | null; new_rowid: bigint | null; new_id: string | null }
type Snapshot = {
  schema: number
  sequence: bigint
  vectors: OrderedVector[]
  byId: Map<string, OrderedVector>
}

export class RelatedSnapshot {
  private snapshot: Snapshot | undefined
  private readonly schemaVersion
  private readonly bounds
  private readonly changes
  private readonly readRow

  constructor(private readonly db: DatabaseSync) {
    this.schemaVersion = db.prepare('PRAGMA schema_version')
    this.bounds = db.prepare(`SELECT
      (SELECT seq FROM vector_changes ORDER BY seq LIMIT 1) AS first,
      (SELECT seq FROM vector_changes ORDER BY seq DESC LIMIT 1) AS last`)
    this.bounds.setReadBigInts(true)
    this.changes = db.prepare('SELECT old_rowid, new_rowid, new_id FROM vector_changes WHERE seq > ? ORDER BY seq')
    this.changes.setReadBigInts(true)
    this.readRow = storedVectorAtRowId(db, SEARCH_KINDS)
  }

  read(seedId: string) {
    // The sequence, vector rows and seed must all come from the same WAL snapshot. Release it
    // before ranking so a long query cannot pin the writer's WAL.
    this.db.exec('BEGIN')
    try {
      const snapshot = this.refresh()
      const seed = snapshot.byId.get(seedId) ?? readStoredVector(this.db, seedId)
      this.db.exec('COMMIT')
      return { seed, vectors: snapshot.vectors }
    } catch (error) {
      this.snapshot = undefined
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private refresh(): Snapshot {
    const schema = this.schemaVersion.get()!.schema_version as number
    const { first, last } = this.bounds.get() as { first: bigint | null; last: bigint | null }
    const sequence = last ?? 0n
    const snapshot = this.snapshot
    // VACUUM can reassign rowids and bumps the schema version. A gap means older changes were pruned.
    if (!snapshot || snapshot.schema !== schema || sequence < snapshot.sequence ||
        (first !== null && first > snapshot.sequence + 1n)) {
      const vectors: OrderedVector[] = []
      const byId = new Map<string, OrderedVector>()
      for (const row of readStoredVectors(this.db, SEARCH_KINDS)) {
        vectors.push(row)
        byId.set(row.id, row)
      }
      this.snapshot = { schema, sequence, vectors, byId }
      return this.snapshot
    }
    if (snapshot.sequence === sequence) return snapshot

    const changed = new Set<bigint>()
    for (const change of this.changes.iterate(snapshot.sequence) as Iterable<Change>) {
      const { old_rowid: oldRow, new_rowid: newRow, new_id: id } = change
      if (oldRow !== null) changed.add(oldRow)
      if (newRow !== null) changed.add(newRow)
      // REPLACE can evict the prior row for this id without firing its DELETE trigger.
      const replaced = id === null ? undefined : snapshot.byId.get(id)
      if (replaced) changed.add(replaced.rowId)
    }
    for (const rowId of changed) this.applyRow(snapshot, rowId, this.readRow(rowId))
    snapshot.sequence = sequence
    return snapshot
  }

  private applyRow({ vectors, byId }: Snapshot, rowId: bigint, row: OrderedVector | undefined): void {
    // Maintain the table's rowid order so equal scores rank exactly as in the full scan.
    let left = 0
    let right = vectors.length
    while (left < right) {
      const middle = left + Math.floor((right - left) / 2)
      if (vectors[middle].rowId < rowId) left = middle + 1
      else right = middle
    }
    const previous = vectors[left]
    if (previous?.rowId === rowId) {
      if (byId.get(previous.id) === previous) byId.delete(previous.id)
      if (row) vectors[left] = row
      else vectors.splice(left, 1)
    } else if (row) {
      vectors.splice(left, 0, row)
    }
    if (row) byId.set(row.id, row)
  }
}
