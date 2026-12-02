import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { query, run } from '../src/main/sqlite'
import { scanTriageSource } from '../src/main/triage-scan'

vi.mock('../src/main/well', () => ({ ocrImage: async () => '', makePoster: async () => false }))

const fixtures: string[] = []
afterEach(() => {
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true })
})

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sw-triage-recovery-'))
  fixtures.push(root)
  const captures = join(root, 'captures')
  const well = join(root, 'well')
  const file = join(captures, 'capture.png')
  const database = join(well, 'triage.db')
  const scan = () => scanTriageSource(root, well, captures)
  mkdirSync(captures)
  writeFileSync(file, 'known original')
  await scan()
  const rows = () => query<{ rowid: number; hash: string; scanned_at: string; size: string; mtime: string }>(
    database, "SELECT rowid,hash,scanned_at,size,mtime FROM triage_fts WHERE rel_path = 'capture.png'")
  const observations = () => query(database, 'SELECT * FROM triage_relocation_observations')
  const [first] = await rows()
  // SQLite cannot attach a trigger to FTS5. Keep its columns and row identifiers
  // in an ordinary table so the real scan can reach a deterministic insert error.
  await run(database, `ALTER TABLE triage_fts RENAME TO fixture_previous;
    CREATE TABLE triage_fts AS SELECT * FROM fixture_previous ORDER BY rowid;
    CREATE TRIGGER reject_capture BEFORE INSERT ON triage_fts
      WHEN NEW.rel_path = 'capture.png' AND NEW.size = '8'
      BEGIN SELECT RAISE(ABORT, 'injected capture publication failure'); END;`)
  await run(database, 'INSERT INTO triage_relocation_observations VALUES(?,?,?,?,?,?)',
    [first.rowid, first.hash, first.scanned_at, first.size, first.mtime, first.hash])
  return { file, captures, database, scan, rows, observations }
}

it('keeps the old capture row and relocation observation when its replacement is refused', async () => {
  const { file, scan, rows, observations } = await fixture()
  const before = await rows()
  const remembered = await observations()
  expect(before).toHaveLength(1)
  expect(remembered).toHaveLength(1)

  writeFileSync(file, 'replaced')
  utimesSync(file, 1, 1)
  await expect(scan()).rejects.toThrow('injected capture publication failure')

  expect(await rows()).toEqual(before)
  expect(await observations()).toEqual(remembered)
  expect(readFileSync(file, 'utf8')).toBe('replaced')
})

it('retries a refused replacement and indexes other names without stale observations', async () => {
  const { file, captures, database, scan, rows, observations } = await fixture()
  const [first] = await rows()
  writeFileSync(file, 'replaced')
  utimesSync(file, 1, 1)
  await expect(scan()).rejects.toThrow('injected capture publication failure')

  const name = "l'été.png"
  const later = 'the next capture'
  writeFileSync(file, later)
  utimesSync(file, 2, 2)
  writeFileSync(join(captures, name), 'a separate screenshot')
  await expect(scan()).resolves.toMatchObject({ indexed: 2, total: 2 })
  const hash = createHash('sha256').update(later).digest('hex').slice(0, 12)
  expect(hash).not.toBe(first.hash)
  expect(await rows()).toEqual([expect.objectContaining({ hash })])
  expect(await observations()).toEqual([])
  expect(await query(database, 'SELECT rel_path FROM triage_fts WHERE rel_path = ?', [name])).toEqual([{ rel_path: name }])
})
