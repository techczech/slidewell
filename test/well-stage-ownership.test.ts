import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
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
  writeFileSync(join(ocr, 'vision_ocr'), "#!/bin/sh\\nprintf '{}\\n'\\n", { mode: 0o700 })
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
