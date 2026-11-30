import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { RelatedSnapshot } from '../src/main/air-finder/related-snapshot'
import { SEARCH_KINDS, rank } from '../src/main/picture-search/engine'
import { readStoredVector, readStoredVectors, VectorStore } from '../src/main/picture-search/vector-store'

const seedId = 'slide:seed#1'
const firstId = 'well:first'
const secondId = 'slide:allowed#1'
const thirdId = 'slide:allowed#2'

function withIndex(run: (fixture: {
  writer: DatabaseSync
  put: (id: string, score: number) => void
  snapshot: RelatedSnapshot
  readFresh: (id: string) => ReturnType<RelatedSnapshot['read']>
  store: VectorStore
}) => void, { compactableRowIds = false } = {}) {
  const file = join(mkdtempSync(join(tmpdir(), 'related-')), 'picture-search.db')
  // The app opens an existing v1 index before it starts the read-only worker.
  const writer = new DatabaseSync(file)
  writer.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta VALUES ('schema_version', '1');
    CREATE TABLE vectors(id TEXT${compactableRowIds ? '' : ' PRIMARY KEY'}, kind TEXT NOT NULL, presentation_id TEXT,
      slide_order INTEGER, well_id TEXT, path TEXT NOT NULL, file_size INTEGER NOT NULL,
      file_mtime_ms INTEGER NOT NULL, embedded_at TEXT NOT NULL, vector BLOB NOT NULL)`)
  const rawPut = writer.prepare("INSERT INTO vectors VALUES (?, ?, NULL, NULL, NULL, '', 0, 0, '', ?)")
  rawPut.run(seedId, 'slide', Float32Array.of(1, 0))
  rawPut.run(firstId, 'well-image', Float32Array.of(0.8, 0.6))
  rawPut.run(secondId, 'slide', Float32Array.of(0.8, 0.6))
  expect(writer.prepare("SELECT name FROM sqlite_schema WHERE name = 'vector_changes'").get()).toBeUndefined()
  const store = new VectorStore(file)
  // SQLite can preserve rowids when it copies indexed tables during VACUUM. Allow compaction
  // in this fixture while keeping the vector columns and the real change triggers.
  if (compactableRowIds) writer.exec('DROP INDEX vectors_kind')
  const reader = new DatabaseSync(file, { readOnly: true })
  try {
    run({
      writer, store, snapshot: new RelatedSnapshot(reader),
      readFresh: (id) => {
        const vectors = Array.from(readStoredVectors(reader, SEARCH_KINDS))
        return { seed: vectors.find((row) => row.id === id) ?? readStoredVector(reader, id), vectors }
      },
      put: (id, score) => {
        store.put({ id, kind: id.startsWith('well:') ? 'well-image' : 'slide', path: '', size: 0, mtimeMs: 0 },
          Float32Array.of(score, Math.sqrt(1 - score ** 2)))
      }
    })
  } finally {
    reader.close()
    store.close()
    writer.close()
  }
}

describe('Related snapshot over the picture index', () => {
  it('refreshes committed writes in place, preserving SQLite tie order and ignoring rolled-back writes', () => {
    withIndex(({ writer, put, snapshot, store }) => {
      const query = () => {
        const { seed, vectors } = snapshot.read(seedId)
        return rank(seed!.vector, vectors, 40, seedId, SEARCH_KINDS).map(({ id }) => id)
      }
      expect(query()).toEqual([firstId, secondId])
      const first = snapshot.read(firstId).seed
      expect(snapshot.read(firstId).seed).toBe(first)
      writer.exec("INSERT INTO meta VALUES ('fixture_status', 'ready')")
      expect(snapshot.read(firstId).seed).toBe(first)

      put(thirdId, 0.95)
      expect(query()).toEqual([thirdId, firstId, secondId])
      put(thirdId, 0.7)
      expect(query()).toEqual([firstId, secondId, thirdId])

      writer.exec('BEGIN IMMEDIATE')
      writer.prepare('UPDATE vectors SET vector = ? WHERE id = ?').run(Float32Array.of(1, 0), thirdId)
      expect(query()).toEqual([firstId, secondId, thirdId])
      writer.exec('ROLLBACK')
      expect(query()).toEqual([firstId, secondId, thirdId])

      store.putFailure({ id: thirdId, kind: 'slide', path: '', size: 0, mtimeMs: 0 }, 'fixture failure')
      expect(query()).toEqual([firstId, secondId])
      expect(snapshot.read(firstId).seed).toBe(first)
      expect(snapshot.read(thirdId).seed).toBeNull()

      // SQLite's REPLACE can move the id to a new rowid without firing a DELETE trigger.
      writer.prepare('INSERT OR REPLACE INTO vectors SELECT * FROM vectors WHERE id = ?').run(firstId)
      expect(query()).toEqual([secondId, firstId])
    })
  })

  it('reads legacy vectors after the writer installs the change triggers', () => {
    withIndex(({ put, snapshot, readFresh }) => {
      const first = snapshot.read(firstId)
      expect(first.seed?.vector).toEqual(Float32Array.of(0.8, 0.6))
      expect(first.vectors.map(({ id }) => id)).toEqual([seedId, firstId, secondId])
      expect(first).toEqual(readFresh(firstId))

      put(firstId, 1)
      expect(snapshot.read(firstId)).toEqual(readFresh(firstId))
      expect(snapshot.read(firstId).seed?.vector).toEqual(Float32Array.of(1, 0))
    })
  })

  it.each([
    { layout: 'the indexed application schema', compactableRowIds: false },
    { layout: 'a fixture whose rowids compact', compactableRowIds: true }
  ])('reloads after VACUUM with $layout', ({ compactableRowIds }) => {
    withIndex(({ writer, snapshot, readFresh }) => {
      writer.prepare('DELETE FROM vectors WHERE id = ?').run(seedId)
      const previous = snapshot.read(firstId)
      expect(previous).toEqual(readFresh(firstId))
      expect(previous.vectors.map(({ rowId }) => rowId)).toEqual([2n, 3n])
      const latestChange = writer.prepare('SELECT MAX(seq) AS seq FROM vector_changes')

      const sequence = latestChange.get()
      writer.exec('VACUUM')
      expect(latestChange.get()).toEqual(sequence)

      const fresh = readFresh(firstId)
      if (compactableRowIds) expect(fresh.vectors.map(({ rowId }) => rowId)).toEqual([1n, 2n])
      const actual = snapshot.read(firstId)
      expect.soft(actual.seed).not.toBe(previous.seed)
      expect(actual).toEqual(fresh)
    }, { compactableRowIds })
  })

  it('applies a local archive reset through the writer without resetting change history', () => {
    withIndex(({ writer, store, snapshot, readFresh, put }) => {
      put(firstId, 1)
      const previous = snapshot.read(firstId)
      const latestChange = writer.prepare('SELECT MAX(seq) AS seq FROM vector_changes')
      const before = latestChange.get()!.seq as number

      expect(store.useArchiveRoot('/invented-new-archive')).toEqual(expect.arrayContaining([seedId, secondId]))

      expect(latestChange.get()!.seq).toBeGreaterThan(before)
      expect(snapshot.read(seedId)).toEqual(readFresh(seedId))
      expect(snapshot.read(seedId).seed).toBeNull()
      expect(snapshot.read(firstId)).toEqual(readFresh(firstId))
      expect(snapshot.read(firstId).seed).toBe(previous.seed)
    })
  })

  it('reloads after falling behind the retained changes and resumes applying small changes', () => {
    withIndex(({ writer, put, snapshot, readFresh }) => {
      const first = snapshot.read(firstId).seed
      writer.exec('BEGIN IMMEDIATE')
      writer.prepare('DELETE FROM vectors WHERE id = ?').run(secondId)
      const update = writer.prepare('UPDATE vectors SET vector = ? WHERE id = ?')
      // Push the deletion beyond the retained window.
      for (let i = 0; i < 2_050; i++) update.run(Float32Array.of(0, 1), firstId)
      writer.exec('COMMIT')

      expect(snapshot.read(secondId)).toEqual(readFresh(secondId))
      expect(snapshot.read(secondId).seed).toBeNull()
      const reloaded = snapshot.read(firstId).seed
      expect(reloaded).not.toBe(first)
      expect(reloaded?.vector).toEqual(Float32Array.of(0, 1))
      put(thirdId, 0.99)
      expect(snapshot.read(thirdId).seed?.id).toBe(thirdId)
      expect(snapshot.read(firstId).seed).toBe(reloaded)
    })
  })
})
