import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ensureWell, ingestScreenshot, searchWell } from '../src/main/well'

it('publishes a screenshot row only if its source relation was saved', async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sw-source-tx-')))
  const well = join(scratch, 'well')
  const source = join(scratch, 'generated.mp4')
  const tools = join(scratch, 'tools', 'ocr')
  const bytes = Buffer.from('generated capture bytes')
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12)
  try {
    mkdirSync(tools, { recursive: true })
    writeFileSync(join(tools, 'vision_ocr'), "#!/bin/sh\nprintf '{}\\n'\n", { mode: 0o700 })
    writeFileSync(source, bytes)
    await ensureWell(well)
    const triage = new DatabaseSync(join(well, 'triage.db'))
    try {
      triage.exec('CREATE TABLE triage_decisions (hash TEXT PRIMARY KEY, state TEXT NOT NULL)')
      triage.prepare("INSERT INTO triage_decisions VALUES (?, 'emptied')").run(hash)
    } finally { triage.close() }
    const db = new DatabaseSync(join(well, 'well.db'))
    try {
      db.exec(`CREATE TABLE source_link_fixture (refuse INTEGER);
        INSERT INTO source_link_fixture VALUES (1);
        CREATE TRIGGER refuse_source_link BEFORE INSERT ON well_sources
        WHEN (SELECT refuse FROM source_link_fixture)
        BEGIN SELECT RAISE(ABORT, 'test refuses source relation'); END`)
      await expect(ingestScreenshot(scratch, well, source)).rejects.toThrow('test refuses source relation')
      expect(db.prepare('SELECT count(*) AS rows FROM well_fts').get()).toEqual({ rows: 0 })
      expect(await searchWell(well, '')).toEqual([])
      expect(readFileSync(source)).toEqual(bytes)

      db.exec('UPDATE source_link_fixture SET refuse = 0')
      const stored = await ingestScreenshot(scratch, well, source)
      expect(stored?.sourceHash).toBe(hash)
      expect(db.prepare('SELECT well_id, source_hash FROM well_sources').all()).toEqual([{ well_id: stored?.id, source_hash: hash }])
      expect(db.prepare('SELECT count(*) AS rows FROM well_fts').get()).toEqual({ rows: 1 })
      expect(await searchWell(well, '')).toEqual([])
    } finally { db.close() }
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})
