import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppHandle } from '../src/main/app-handle'

const { showMessageBox, showItemInFolder, extract } = vi.hoisted(() => ({
  showMessageBox: vi.fn(),
  showItemInFolder: vi.fn(),
  extract: vi.fn()
}))
const faults = vi.hoisted(() => ({ partialOutline: false, partialAsset: false }))
vi.mock('node:fs', async (loadOriginal) => {
  const fs = await loadOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      const [file, data, options] = args
      if (faults.partialOutline && typeof data === 'string' && data.includes('\n# Generated slides')) {
        fs.writeFileSync(file, data.slice(0, 8), options)
        throw Object.assign(new Error('injected partial output'), { code: 'ENOSPC' })
      }
      return fs.writeFileSync(...args)
    },
    copyFileSync: (...args: Parameters<typeof fs.copyFileSync>) => {
      const [source, destination] = args
      if (faults.partialAsset && typeof source === 'string' && source.endsWith('/fixture.png')) {
        fs.writeFileSync(destination, 'partial')
        throw Object.assign(new Error('injected partial asset'), { code: 'ENOSPC' })
      }
      return fs.copyFileSync(...args)
    }
  }
})
vi.mock('electron', () => ({ dialog: { showMessageBox }, shell: { showItemInFolder } }))
vi.mock('../src/main/ingest', () => ({ runPythonStep: extract }))
vi.mock('../src/main/archive', () => ({ sqlite3Binary: () => '/usr/bin/sqlite3' }))
vi.mock('../src/main/deckmeta', () => ({ invalidateDeckMeta: vi.fn(), setOwnerNames: vi.fn() }))

const { install } = await import('../src/main/archive-streams-ipc')
const fixtures: string[] = []
afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true })
  faults.partialOutline = false
  faults.partialAsset = false
  vi.resetAllMocks()
})

function fixture(replaceDuringExtraction = false) {
  const root = mkdtempSync(join(tmpdir(), 'sw-convert-authority-'))
  fixtures.push(root)
  const out = join(root, 'deck')
  const old = join(root, 'original-target')
  const marker = 'deck-outline.md'
  mkdirSync(out)
  writeFileSync(join(out, marker), 'the already saved outline')
  const replace = () => {
    renameSync(out, old)
    mkdirSync(out)
    writeFileSync(join(out, marker), 'the replacement directory outline')
  }
  extract.mockImplementation(async (_python, _archive, step: { args: string[] }) => {
    const deck = join(step.args.at(-1)!, 'generated')
    mkdirSync(deck, { recursive: true })
    writeFileSync(join(deck, 'fixture.png'), 'invented new asset')
    writeFileSync(join(deck, 'presentation.json'), JSON.stringify({
      metadata: { title: 'Generated slides' },
      sections: [{ slides: [{ content: [{ type: 'image', src: 'fixture.png' }] }] }]
    }))
    if (replaceDuringExtraction) replace()
    return 0
  })
  showMessageBox.mockResolvedValue({ response: 1 })
  const handlers = new Map<string, Parameters<AppHandle>[1]>()
  install({
    appHandle: (channel, handler) => void handlers.set(channel, handler),
    archiveRoot: () => root, archiveAvailable: () => true,
    othersArchiveRootResolved: () => join(root, 'others'), conversionsRootResolved: () => null,
    readConfig: () => ({}), writeConfig: vi.fn(), cacheDir: () => root, python: () => 'unused',
    pictureSearch: null, sendLine: vi.fn(), sendConvertLine: vi.fn()
  })
  const run = (outDir = out) => handlers.get('convert:run')!({} as IpcMainInvokeEvent, { outDir, pptxPath: join(root, 'generated.pptx'), ocr: false })
  return { root, out, old, marker, replace, run }
}

it('preserves both folders when Convert confirmation is for a different directory', async () => {
  const { out, old, marker, replace, run } = fixture()
  showMessageBox.mockImplementationOnce(async () => {
    replace()
    return { response: 1 }
  })

  await expect(run()).resolves.toMatchObject({ ok: false })
  expect(readFileSync(join(out, marker), 'utf8')).toBe('the replacement directory outline')
  expect(readFileSync(join(old, marker), 'utf8')).toBe('the already saved outline')
  expect(readdirSync(out)).toEqual([marker])
  expect(extract).not.toHaveBeenCalled()
  expect(showItemInFolder).not.toHaveBeenCalled()
})

it('checks the destination after extraction before emitting an Outline', async () => {
  const { out, old, marker, run } = fixture(true)

  await expect(run()).resolves.toMatchObject({ ok: false })
  expect(extract).toHaveBeenCalledTimes(1)
  expect(readFileSync(join(out, marker), 'utf8')).toBe('the replacement directory outline')
  expect(readFileSync(join(old, marker), 'utf8')).toBe('the already saved outline')
  expect(readdirSync(out)).toEqual([marker])
  expect(showItemInFolder).not.toHaveBeenCalled()
})

it('writes the Outline to the same confirmed destination in the ordinary case', async () => {
  const { out, marker, run } = fixture()

  await expect(run()).resolves.toMatchObject({ ok: true, outDir: out })
  expect(readFileSync(join(out, marker), 'utf8')).toContain('Generated slides')
  expect(readFileSync(join(out, 'deck-abstract.md'), 'utf8')).toContain('origin: external')
  expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(join(out, marker))
})

it('refuses to create a new output under a parent replaced during extraction', async () => {
  const { root, run } = fixture()
  const parent = join(root, 'chosen-parent')
  const saved = join(root, 'saved-parent')
  const target = join(parent, 'new-deck')
  mkdirSync(parent)
  writeFileSync(join(parent, 'marker.txt'), 'original parent')
  const generate = extract.getMockImplementation()!
  extract.mockImplementationOnce(async (...args: unknown[]) => {
    renameSync(parent, saved)
    mkdirSync(parent)
    writeFileSync(join(parent, 'marker.txt'), 'different parent')
    return generate(...args)
  })

  await expect(run(target)).resolves.toMatchObject({ ok: false })
  expect(existsSync(target)).toBe(false)
  expect(readFileSync(join(saved, 'marker.txt'), 'utf8')).toBe('original parent')
  expect(readFileSync(join(parent, 'marker.txt'), 'utf8')).toBe('different parent')
  expect(showMessageBox).not.toHaveBeenCalled()
  expect(showItemInFolder).not.toHaveBeenCalled()
})

it('creates an absent output under its unchanged parent', async () => {
  const { root, run } = fixture()
  const parent = join(root, 'chosen-parent')
  const target = join(parent, 'new-deck')
  mkdirSync(parent)

  await expect(run(target)).resolves.toMatchObject({ ok: true, outDir: target })
  expect(readFileSync(join(target, 'new-deck-outline.md'), 'utf8')).toContain('Generated slides')
  expect(showMessageBox).not.toHaveBeenCalled()
})

it('preserves an existing Outline when writing the new output fails partway through', async () => {
  const { out, marker, run } = fixture()
  faults.partialOutline = true

  await expect(run()).resolves.toMatchObject({ ok: false, error: 'injected partial output' })
  expect(readFileSync(join(out, marker), 'utf8')).toBe('the already saved outline')
  expect(existsSync(join(out, 'deck-abstract.md'))).toBe(false)
  expect(showItemInFolder).not.toHaveBeenCalled()
})

it('keeps an old asset when reading a partial replacement fails', async () => {
  const { out, run } = fixture()
  const assets = join(out, 'assets')
  const file = join(assets, 'fixture.png')
  mkdirSync(assets)
  writeFileSync(file, 'the previous complete asset')
  faults.partialAsset = true

  await expect(run()).resolves.toMatchObject({ ok: true })
  expect(readFileSync(file, 'utf8')).toBe('the previous complete asset')
  expect(readdirSync(assets)).toEqual(['fixture.png'])
})
