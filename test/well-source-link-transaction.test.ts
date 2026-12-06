import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { expect, it } from 'vitest'
import { ensureWell, ingestScreenshot, searchWell, wellByIds } from '../src/main/well'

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
