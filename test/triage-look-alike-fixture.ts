import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { onTestFinished } from 'vitest'
import { STORE_FILE, triageImageId, VectorStore } from '../src/main/picture-search/vector-store'
import { ensureTriage, triageDb } from '../src/main/triage-store'

export async function triageLookAlikeFixture() {
  const retained = process.env.SLIDEWELL_TRIAGE_TEST_SCRATCH
  const root = mkdtempSync(join(retained ?? tmpdir(), 'sw-group-'))
  const file = triageDb(root)
  writeFileSync(file, '', { flag: 'wx' })
  await ensureTriage(root)
  const pictureFile = join(root, STORE_FILE)
  const pictures = new VectorStore(pictureFile, { dim: '768' })
  onTestFinished(() => {
    pictures.close()
    if (!retained) rmSync(root, { recursive: true, force: true })
  })
  function sql<T>(fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(file)
    try {
      return fn(db)
    } finally {
      db.close()
    }
  }
  function imageVector(hash: string, degrees: number) {
    const angle = (degrees * Math.PI) / 180
    const vector = new Float32Array(768)
    vector[0] = Math.cos(angle)
    vector[1] = Math.sin(angle)
    pictures.put({ id: triageImageId(hash), kind: 'triage', path: join(root, hash), size: 0, mtimeMs: 0 }, vector)
  }
  function row(hash: string, mtime: number, { app = 'Preview', kind = 'image', filename = hash, words = 'dashboard' } = {}) {
    sql((db) => db.prepare(`INSERT INTO triage_fts (hash, kind, rel_path, filename, size, mtime, offline, ocr_text, scanned_at, source, app)
      VALUES (?, ?, ?, ?, '1', ?, '1', ?, '2026-11-28', ?, ?)`).run(hash, kind, filename, filename, String(mtime), words, root, app))
  }
  return { root, file, pictureFile, sql, imageVector, row }
}
