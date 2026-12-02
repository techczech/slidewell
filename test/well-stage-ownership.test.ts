import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ensureWell, ingestScreenshot } from '../src/main/well'

vi.mock('node:crypto', async (loadOriginal) => {
  const crypto = await loadOriginal<typeof import('node:crypto')>()
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) }
})

it('leaves a temporary Well file that the current ingest did not open', async () => {
  const root = mkdtempSync(join(tmpdir(), 'well-stage-owner-'))
  const well = join(root, 'well')
  const ocr = join(root, 'tools', 'ocr')
  mkdirSync(ocr, { recursive: true })
  writeFileSync(join(ocr, 'vision_ocr'), "#!/bin/sh\nprintf '{}\n'\n", { mode: 0o700 })
  const source = join(root, 'capture.mp4')
  writeFileSync(source, 'Generated capture')
  await ensureWell(well)
  const id = 'b3e6f057-c40d-4f3f-8c1d-35aba15a53d9'
  const stage = join(well, 'images', `.slidewell-${id}.tmp.mp4`)
  writeFileSync(stage, 'Earlier generated stage')

  vi.mocked(randomUUID).mockReturnValueOnce(id)
  await expect(ingestScreenshot(root, well, source)).rejects.toMatchObject({ code: 'EEXIST' })
  expect(readFileSync(stage, 'utf8')).toBe('Earlier generated stage')
  expect(readFileSync(source, 'utf8')).toBe('Generated capture')
  const saved = await ingestScreenshot(root, well, source)
  expect(saved?.created).toBe(true)
  expect(readFileSync(stage, 'utf8')).toBe('Earlier generated stage')
})


it('keeps both prior files if an earlier name occupies the recovery stage', async () => {
  const root = mkdtempSync(join(tmpdir(), 'well-recovery-stage-owner-'))
  const well = join(root, 'well')
  const ocr = join(root, 'tools', 'ocr')
  mkdirSync(ocr, { recursive: true })
  writeFileSync(join(ocr, 'vision_ocr'), "#!/bin/sh\nprintf '{}\n'\n", { mode: 0o700 })
  const source = join(root, 'capture.mp4')
  writeFileSync(source, 'Generated capture')
  const initial = await ingestScreenshot(root, well, source)
  if (!initial) throw new Error('Generated capture was not imported')
  const active = join(well, initial.relPath)
  writeFileSync(active, 'Earlier modified Well file')
  const own = 'b93472c8-a271-41db-b4d9-5023c97772a9'
  const existing = '78dfb017-8b43-4ef3-b291-fbd8aa25dee9'
  const ownStage = join(well, 'images', `.slidewell-${own}.tmp.mp4`)
  const occupied = join(well, 'images', `.slidewell-${existing}.tmp.mp4`)
  writeFileSync(occupied, 'Earlier generated stage')
  vi.mocked(randomUUID).mockReturnValueOnce(own).mockReturnValueOnce(existing)

  await expect(ingestScreenshot(root, well, source)).rejects.toMatchObject({ code: 'EEXIST' })
  expect(existsSync(ownStage)).toBe(false)
  expect(readFileSync(active, 'utf8')).toBe('Earlier modified Well file')
  expect(readFileSync(occupied, 'utf8')).toBe('Earlier generated stage')

  expect((await ingestScreenshot(root, well, source))?.created).toBe(true)
  expect(readFileSync(active, 'utf8')).toBe('Generated capture')
  expect(readFileSync(occupied, 'utf8')).toBe('Earlier generated stage')
})
