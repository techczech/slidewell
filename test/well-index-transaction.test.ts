import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'slidewell-index-')))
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

it('can publish an ordinary search row through a selected directory alias', async () => {
  const { archive, well, first } = await fixture()
  const alias = join(dirname(well), 'selected-alias')
  symlinkSync(well, alias, 'dir')

  await expect(ingestScreenshot(archive, alias, first)).resolves.toMatchObject({ created: true })
  expect(await searchWell(well, '')).toEqual([
    expect.objectContaining({ notes: 'Captured file: first.mp4' })
  ])
})
