import type { ExecFileException, ExecFileOptions } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ensureWell, ingestScreenshot, ingestVideo } from '../src/main/well'

vi.mock('node:crypto', async (loadOriginal) => {
  const crypto = await loadOriginal<typeof import('node:crypto')>()
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) }
})

const posterOutput = vi.hoisted(() => vi.fn<(args: readonly string[]) => void>())
vi.mock('node:child_process', async (loadOriginal) => {
  const childProcess = await loadOriginal<typeof import('node:child_process')>()
  return {
    ...childProcess,
    execFile(
      file: string,
      args: readonly string[],
      options: ExecFileOptions,
      callback: (error: ExecFileException | null, stdout: string | Buffer, stderr: string | Buffer) => void
    ) {
      if (!args.includes('-frames:v')) return childProcess.execFile(file, args, options, callback)
      posterOutput(args)
      queueMicrotask(() => callback(null, '', ''))
      return new childProcess.ChildProcess()
    }
  }
})

const capture = Buffer.from('Generated capture')
const earlierStage = Buffer.from('Earlier generated stage')
const earlierActive = Buffer.from('Earlier modified Well file')
let root: string
let well: string
let source: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'well-stage-owner-'))
  well = join(root, 'well')
  source = join(root, 'capture.mp4')
  const ocr = join(root, 'tools', 'ocr')
  mkdirSync(ocr, { recursive: true })
  writeFileSync(join(ocr, 'vision_ocr'), "#!/bin/sh\nprintf '{}\\n'\n", { mode: 0o700 })
  writeFileSync(source, capture)
})

afterEach(() => {
  vi.mocked(randomUUID).mockReset()
  posterOutput.mockReset()
  rmSync(root, { force: true, recursive: true })
})

it('leaves a temporary Well file that the current ingest did not open', async () => {
  await ensureWell(well)
  const images = join(well, 'images')
  const id = 'b3e6f057-c40d-4f3f-8c1d-35aba15a53d9'
  const stage = join(images, `.slidewell-${id}.tmp.mp4`)
  writeFileSync(stage, earlierStage)

  vi.mocked(randomUUID).mockReturnValueOnce(id)
  await expect(ingestScreenshot(root, well, source)).rejects.toMatchObject({ code: 'EEXIST' })
  expect(readFileSync(stage)).toEqual(earlierStage)
  expect(readFileSync(source)).toEqual(capture)
  expect(readdirSync(images)).toEqual([basename(stage)])

  const saved = await ingestScreenshot(root, well, source)
  if (!saved) throw new Error('Generated capture was not imported')
  expect(saved.created).toBe(true)
  const media = join(well, saved.relPath)
  const sidecar = join(images, `${basename(media, '.mp4')}.yml`)
  expect(readFileSync(media)).toEqual(capture)
  const metadata = readFileSync(sidecar, 'utf8')
  expect(metadata).toContain(`id: ${saved.id}\n`)
  expect(metadata).toContain('source: screenshot\n')
  expect(metadata).toContain('notes: "Captured file: capture.mp4"\n')

  expect((await ingestScreenshot(root, well, source))?.created).toBe(false)
  expect(readdirSync(images).sort()).toEqual([basename(stage), basename(media), basename(sidecar)].sort())
  expect(readFileSync(sidecar, 'utf8')).toBe(metadata)
  expect(readFileSync(stage)).toEqual(earlierStage)
  expect(readFileSync(source)).toEqual(capture)
})

it('keeps both prior files if an earlier name occupies the recovery stage', async () => {
  const initial = await ingestScreenshot(root, well, source)
  if (!initial) throw new Error('Generated capture was not imported')
  const images = join(well, 'images')
  const active = join(well, initial.relPath)
  writeFileSync(active, earlierActive)
  const own = 'b93472c8-a271-41db-b4d9-5023c97772a9'
  const existing = '78dfb017-8b43-4ef3-b291-fbd8aa25dee9'
  const ownStage = `.slidewell-${own}.tmp.mp4`
  const occupied = join(images, `.slidewell-${existing}.tmp.mp4`)
  const recoveries = () => readdirSync(images).filter((name) => name.includes('.recovered-'))
  writeFileSync(occupied, earlierStage)
  vi.mocked(randomUUID).mockReturnValueOnce(own).mockReturnValueOnce(existing)

  await expect(ingestScreenshot(root, well, source)).rejects.toMatchObject({ code: 'EEXIST' })
  expect(readFileSync(active)).toEqual(earlierActive)
  expect(readFileSync(occupied)).toEqual(earlierStage)
  expect(readFileSync(source)).toEqual(capture)
  expect(readdirSync(images)).not.toContain(ownStage)
  expect(recoveries()).toEqual([])

  expect((await ingestScreenshot(root, well, source))?.created).toBe(true)
  expect(readFileSync(active)).toEqual(capture)
  expect(readFileSync(occupied)).toEqual(earlierStage)
  const saved = recoveries()
  expect(saved).toHaveLength(1)
  expect(readFileSync(join(images, saved[0]))).toEqual(earlierActive)
  expect(readdirSync(images).filter((name) => name.includes('.tmp'))).toEqual([basename(occupied)])
  expect(readFileSync(source)).toEqual(capture)
})

it.each([
  { name: 'discards the empty stage after two successful callbacks', writesPoster: false },
  { name: 'publishes the non-empty poster from the fallback callback', writesPoster: true }
])('$name', async ({ writesPoster }) => {
  const bytes = Buffer.from('Generated poster bytes')
  posterOutput.mockImplementation((args) => {
    if (writesPoster && args[1 + args.indexOf('-ss')] === '0') writeFileSync(args[args.length - 1], bytes)
  })

  const saved = await ingestVideo(root, well, source)
  if (!saved) throw new Error('Generated video was not imported')
  const videos = join(well, 'videos')
  const media = basename(saved.relPath)
  const stem = basename(media, '.mp4')
  const poster = `${stem}.jpg`
  const expectedFiles = [media, `${stem}.yml`]
  if (writesPoster) expectedFiles.push(poster)

  expect(readdirSync(videos).sort()).toEqual(expectedFiles.sort())
  expect(posterOutput.mock.calls.map(([args]) => args[1 + args.indexOf('-ss')])).toEqual(['1', '0'])
  expect(readFileSync(join(videos, media))).toEqual(capture)
  if (writesPoster) expect(readFileSync(join(videos, poster))).toEqual(bytes)
})
