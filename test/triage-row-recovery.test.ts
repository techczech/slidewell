import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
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

function fixtureRoot() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'sw-triage-recovery-'))
  fixtures.push(root)
  return root
}

async function fixture(unrelated?: { name: string; bytes: string }) {
  const root = fixtureRoot()
  const captures = join(root, 'captures')
  const well = join(root, 'well')
  const file = join(captures, 'capture.png')
  const database = join(well, 'triage.db')
  const scan = () => scanTriageSource(root, well, captures)
  mkdirSync(captures)
  writeFileSync(file, 'known original')
  if (unrelated) writeFileSync(join(captures, unrelated.name), unrelated.bytes)
  await scan()
  const rows = () => query<{ rowid: number; hash: string; scanned_at: string; size: string; mtime: string }>(
    database, "SELECT rowid,hash,scanned_at,size,mtime FROM triage_fts WHERE rel_path = 'capture.png'")
  const observations = () => query<{ triage_rowid: number }>(
    database, 'SELECT * FROM triage_relocation_observations ORDER BY triage_rowid')
  // SQLite cannot attach a trigger to FTS5. Keep its columns and row identifiers
  // in an ordinary table so the real scan can reach a deterministic insert error.
  await run(database, `ALTER TABLE triage_fts RENAME TO fixture_previous;
    CREATE TABLE triage_fts AS SELECT * FROM fixture_previous ORDER BY rowid;
    CREATE TRIGGER reject_capture BEFORE INSERT ON triage_fts
      WHEN NEW.rel_path = 'capture.png' AND NEW.size = '8'
      BEGIN SELECT RAISE(ABORT, 'injected capture publication failure'); END;`)
  await run(database, `INSERT INTO triage_relocation_observations
    SELECT rowid, hash, scanned_at, size, mtime, hash FROM triage_fts;`)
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

it('retries a refused replacement and keeps an unrelated capture and its observation', async () => {
  const name = "l'été.png"
  const unrelatedBytes = 'a separate screenshot'
  const { file, captures, database, scan, rows, observations } = await fixture({ name, bytes: unrelatedBytes })
  const [first] = await rows()
  const unrelatedRows = () => query<{ rowid: number; rel_path: string }>(
    database, 'SELECT rowid, * FROM triage_fts WHERE rel_path = ?', [name])
  const unrelatedBefore = await unrelatedRows()
  const beforeObservations = await observations()
  expect(unrelatedBefore).toEqual([expect.objectContaining({ rel_path: name })])
  expect(beforeObservations.map(({ triage_rowid }) => triage_rowid)).toEqual(
    [first.rowid, unrelatedBefore[0].rowid].sort((a, b) => a - b))

  writeFileSync(file, 'replaced')
  utimesSync(file, 1, 1)
  await expect(scan()).rejects.toThrow('injected capture publication failure')
  expect(await rows()).toEqual([first])
  expect(await unrelatedRows()).toEqual(unrelatedBefore)
  expect(await observations()).toEqual(beforeObservations)
  expect(readFileSync(file, 'utf8')).toBe('replaced')

  const later = 'the next capture'
  writeFileSync(file, later)
  utimesSync(file, 2, 2)
  await expect(scan()).resolves.toMatchObject({ indexed: 1, total: 2 })
  const hash = createHash('sha256').update(later).digest('hex').slice(0, 12)
  expect(hash).not.toBe(first.hash)
  expect(await rows()).toEqual([expect.objectContaining({ hash })])
  expect(await observations()).toEqual(
    beforeObservations.filter(({ triage_rowid }) => triage_rowid === unrelatedBefore[0].rowid))
  expect(await unrelatedRows()).toEqual(unrelatedBefore)
  expect(readFileSync(file, 'utf8')).toBe(later)
  expect(readFileSync(join(captures, name), 'utf8')).toBe(unrelatedBytes)
})

it('indexes a capture when the Well is reached through a symlinked parent', async () => {
  const root = fixtureRoot()
  const parent = join(root, 'well-parent')
  const alias = join(root, 'well-parent-alias')
  const captures = join(root, 'captures')
  mkdirSync(parent)
  symlinkSync(parent, alias, 'dir')
  mkdirSync(captures)
  const bytes = 'capture via a Well alias'
  writeFileSync(join(captures, 'capture.png'), bytes)

  await expect(scanTriageSource(root, join(alias, 'well'), captures))
    .resolves.toMatchObject({ indexed: 1, total: 1 })

  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12)
  expect(await query(join(parent, 'well', 'triage.db'), 'SELECT rel_path, hash FROM triage_fts'))
    .toEqual([{ rel_path: 'capture.png', hash }])
})
