import sharp from 'sharp'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, describe } from 'vitest'
import { run, query } from '../src/main/sqlite'
import { ensureWell, ingestScreenshot, searchWell, wellByIds, recordWellSource } from '../src/main/well'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

describe('well-index-transaction', () => {
const fixtures: string[] = []
afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'slidewell-index-'))
  fixtures.push(root)
  const archive = join(root, 'archive')
  const well = join(root, 'well')
  const db = join(well, 'well.db')
  const ocr = join(archive, 'tools', 'ocr', 'vision_ocr')
  mkdirSync(dirname(ocr), { recursive: true })
  writeFileSync(ocr, "#!/bin/sh\nprintf '{}\\n'\n", { mode: 0o700 })
  const first = join(root, 'first.mp4')
  const second = join(root, 'second.mp4')
  const bytes = Buffer.from('synthetic video copy')
  writeFileSync(first, bytes)
  writeFileSync(second, bytes)
  await ensureWell(well)
  return { archive, well, db, first, second, bytes }
}

it('preserves the prior searchable well row when SQLite refuses its replacement', async () => {
  const { archive, well, db, first, second, bytes } = await fixture()
  // An ordinary table with the same columns gives SQLite a deterministic way
  // to reject the second insert after the corresponding delete has executed.
  await run(db, `DROP TABLE well_fts;
    CREATE TABLE well_fts(id, slug, ext, rel_path, root, source, tags, notes, ocr_text, added_at);
    CREATE TRIGGER reject_second BEFORE INSERT ON well_fts
      WHEN NEW.notes = 'Captured file: second.mp4'
      BEGIN SELECT RAISE(ABORT, 'injected replacement refusal'); END;`)
  await ingestScreenshot(archive, well, first)
  const before = await searchWell(well, '')
  expect(before).toEqual([expect.objectContaining({ notes: 'Captured file: first.mp4' })])

  await expect(ingestScreenshot(archive, well, second)).rejects.toThrow('injected replacement refusal')

  expect(await searchWell(well, '')).toEqual(before)
  expect(readFileSync(join(well, before[0].rel_path))).toEqual(bytes)
  expect(readFileSync(first)).toEqual(bytes)
  expect(readFileSync(second)).toEqual(bytes)
})

it('keeps one searchable FTS row through concurrent reimports of an existing copy', async () => {
  const { archive, well, first, second, bytes } = await fixture()
  const accented = join(dirname(second), "l'été invention.mp4")
  writeFileSync(accented, bytes)
  const initial = await ingestScreenshot(archive, well, first)
  expect(initial).not.toBeNull()

  const repeated = await Promise.all([
    ingestScreenshot(archive, well, second),
    ingestScreenshot(archive, well, second)
  ])
  expect(repeated).toEqual([
    expect.objectContaining({ id: initial?.id, created: false }),
    expect.objectContaining({ id: initial?.id, created: false })
  ])
  expect(await searchWell(well, 'second')).toEqual([
    expect.objectContaining({ id: initial?.id, notes: 'Captured file: second.mp4' })
  ])

  await ingestScreenshot(archive, well, accented)
  const rows = await searchWell(well, 'invention')
  expect(rows).toEqual([
    expect.objectContaining({ id: initial?.id, notes: "Captured file: l'été invention.mp4" })
  ])
  expect(await searchWell(well, 'second')).toEqual([])
  expect(readFileSync(join(well, rows[0].rel_path))).toEqual(bytes)
})
})

describe('well-source-link-transaction', () => {
it('publishes a screenshot row only if its source relation was saved', async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sw-source-tx-')))
  const well = join(scratch, 'well')
  const source = join(scratch, 'generated.png')
  const tools = join(scratch, 'tools', 'ocr')
  const bytes = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#996633' } }).png().toBuffer()
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12)
  try {
    mkdirSync(tools, { recursive: true })
    writeFileSync(join(tools, 'vision_ocr'), "#!/bin/sh\nprintf '{}\\n'\n", { mode: 0o700 })
    writeFileSync(source, bytes)
    await ensureWell(well)
    const db = new DatabaseSync(join(well, 'well.db'))
    try {
      db.exec(`CREATE TABLE source_link_fixture (refuse INTEGER);
        INSERT INTO source_link_fixture VALUES (1);
        CREATE TRIGGER refuse_source_link BEFORE INSERT ON well_sources
        WHEN (SELECT refuse FROM source_link_fixture)
        BEGIN SELECT RAISE(ABORT, 'test refuses source relation'); END`)
      await expect(ingestScreenshot(scratch, well, source)).rejects.toThrow('test refuses source relation')
      expect(db.prepare('SELECT count(*) AS rows FROM well_fts').get()).toEqual({ rows: 0 })
      expect(db.prepare('SELECT well_id, source_hash FROM well_sources').all()).toEqual([])
      expect(await searchWell(well, '')).toEqual([])
      expect(readFileSync(source)).toEqual(bytes)

      db.exec('UPDATE source_link_fixture SET refuse = 0')
      const stored = await ingestScreenshot(scratch, well, source)
      expect(stored?.sourceHash).toBe(hash)
      expect(db.prepare('SELECT well_id, source_hash FROM well_sources').all()).toEqual([{ well_id: stored?.id, source_hash: hash }])
      expect(db.prepare('SELECT count(*) AS rows FROM well_fts').get()).toEqual({ rows: 1 })
      expect(await searchWell(well, '')).toEqual([expect.objectContaining({ id: stored?.id })])
    } finally { db.close() }
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

it('keeps the existing index and source when re-import fails to save its relation', async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sw-source-tx-')))
  const well = join(scratch, 'well')
  const first = join(scratch, 'first.mp4')
  const next = join(scratch, 'later.mp4')
  const tools = join(scratch, 'tools', 'ocr')
  const bytes = Buffer.from('same generated capture bytes')
  try {
    mkdirSync(tools, { recursive: true })
    writeFileSync(join(tools, 'vision_ocr'), "#!/bin/sh\nprintf '{}\\n'\n", { mode: 0o700 })
    writeFileSync(first, bytes)
    writeFileSync(next, bytes)
    const stored = await ingestScreenshot(scratch, well, first)
    expect(stored).not.toBeNull()
    const id = stored!.id
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12)
    const before = await searchWell(well, '')
    expect(before).toEqual([expect.objectContaining({ id, notes: 'Captured file: first.mp4' })])
    const db = new DatabaseSync(join(well, 'well.db'))
    try {
      db.exec(`CREATE TABLE again_fixture (refuse INTEGER);
        INSERT INTO again_fixture VALUES (1);
        CREATE TRIGGER refuse_another_link BEFORE INSERT ON well_sources
        WHEN (SELECT refuse FROM again_fixture)
        BEGIN SELECT RAISE(ABORT, 'test refuses relation during re-import'); END`)
      const relation = () => db.prepare('SELECT well_id, source_hash FROM well_sources').all()
      const linked = [{ well_id: id, source_hash: hash }]
      expect(relation()).toEqual(linked)
      await expect(ingestScreenshot(scratch, well, next)).rejects.toThrow('test refuses relation during re-import')
      expect(await searchWell(well, '')).toEqual(before)
      expect(relation()).toEqual(linked)

      db.exec('UPDATE again_fixture SET refuse = 0')
      expect(await ingestScreenshot(scratch, well, next)).toMatchObject({ id, created: false })
      expect(await searchWell(well, '')).toEqual([
        expect.objectContaining({ id, notes: 'Captured file: later.mp4' })
      ])
      expect(relation()).toEqual(linked)
      expect(readFileSync(first)).toEqual(bytes)
      expect(readFileSync(next)).toEqual(bytes)

      // Empty Bin keeps a source hash but may have no recorded Well id.
      const triage = new DatabaseSync(join(well, 'triage.db'))
      try {
        triage.exec('CREATE TABLE triage_decisions (hash TEXT PRIMARY KEY, state TEXT NOT NULL, well_id TEXT)')
        triage.prepare("INSERT INTO triage_decisions (hash, state) VALUES (?, 'emptied')").run(hash)
      } finally { triage.close() }
      expect(await searchWell(well, 'later')).toEqual([])
      expect(await wellByIds(well, [id])).toEqual([])
      expect(db.prepare('SELECT id FROM well_fts').all()).toEqual([{ id }])
      expect(relation()).toEqual(linked)
    } finally { db.close() }
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})
})

describe('well-sources-reopen', () => {
const fixtures: string[] = []
afterEach(() => {
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true })
})

it('prepares source links when the well directory is replaced at the same path', async () => {
  const root = mkdtempSync(join(tmpdir(), 'slidewell-source-links-'))
  fixtures.push(root)
  const well = join(root, 'well')
  const previous = join(root, 'previous')
  const rows = (folder: string) => query(join(folder, 'well.db'), 'SELECT well_id, source_hash FROM well_sources ORDER BY well_id')
  await ensureWell(well)
  await recordWellSource(well, 'existing', 'first-source')
  renameSync(well, previous)

  await ensureWell(well)
  await recordWellSource(well, 'current', 'second-source')

  expect(await rows(well)).toEqual([{ well_id: 'current', source_hash: 'second-source' }])
  expect(await rows(previous)).toEqual([{ well_id: 'existing', source_hash: 'first-source' }])
})

it('prepares a new source table when only well.db is replaced', async () => {
  const root = mkdtempSync(join(tmpdir(), 'slidewell-source-links-'))
  fixtures.push(root)
  const database = join(root, 'well.db')
  const previous = join(root, 'previous.db')
  await ensureWell(root)
  await recordWellSource(root, 'existing', 'first-source')
  renameSync(database, previous)

  await ensureWell(root)
  await recordWellSource(root, 'current', 'second-source')

  expect(await query(database, 'SELECT well_id FROM well_sources')).toEqual([{ well_id: 'current' }])
  expect(await query(previous, 'SELECT well_id FROM well_sources')).toEqual([{ well_id: 'existing' }])
})
})
