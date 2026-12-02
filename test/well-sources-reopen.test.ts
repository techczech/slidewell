import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { query } from '../src/main/sqlite'
import { ensureWell, recordWellSource } from '../src/main/well'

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
