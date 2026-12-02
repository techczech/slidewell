import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { run } from '../src/main/sqlite'
import { ensureWell, ingestScreenshot, searchWell } from '../src/main/well'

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
