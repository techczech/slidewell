import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import * as disk from 'node:fs'
import { mkdirSync, mkdtempSync, promises as fs, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppHandle } from '../src/main/app-handle'
import { query } from '../src/main/sqlite'
import { getTriageDecision, scanTriageSource } from '../src/main/triage'
import { triageDb } from '../src/main/triage-store'
import type { CaptureFolderStatus, TriageItem } from '../src/preload'

const { watch, ocrImage, download, chooseFolder } = vi.hoisted(() => ({
  watch: vi.fn(),
  ocrImage: vi.fn(async () => ''),
  download: vi.fn(async (_path: string): Promise<void> => { throw new Error('Invented capture download refused') }),
  chooseFolder: vi.fn()
}))
const app = new EventEmitter()
const handlers = new Map<string, Parameters<AppHandle>[1]>()
vi.mock('electron', () => ({
  app,
  ipcMain: { handle: (channel: string, handler: Parameters<AppHandle>[1]) => handlers.set(channel, handler) },
  clipboard: {},
  dialog: { showOpenDialog: chooseFolder }
}))
vi.mock('node:fs', async (load) => ({ ...(await load<typeof import('node:fs')>()), watch }))
vi.mock('../src/main/backlog-ipc', () => ({ registerBacklogIpc: () => undefined }))
vi.mock('../src/main/cleanshot-folder', () => ({ cleanShotNameTemplate: async () => null, cleanShotFolder: async () => null }))
vi.mock('../src/main/online-only', async (load) => ({
  ...(await load<typeof import('../src/main/online-only')>()),
  captureDownloadRoot: async (path: string) => path,
  downloadOnlineOnly: download
}))
vi.mock('../src/main/well', () => ({ ocrImage }))
vi.mock('../src/main/triage', async (load) => {
  const actual = await load<typeof import('../src/main/triage')>()
  return { ...actual, scanTriageSource: vi.fn(actual.scanTriageSource) }
})

const { createCaptureSources } = await import('../src/main/capture-sources-ipc')

type InstallDeps = Parameters<ReturnType<typeof createCaptureSources>['install']>[0]
type NativeListener = (event: string, name: string) => void
const scan = vi.mocked(scanTriageSource)
const send = vi.fn()
const window = {
  webContents: { send },
  isVisible: vi.fn(() => true),
  isDestroyed: () => false,
  isMinimized: () => false
} as unknown as NonNullable<ReturnType<InstallDeps['getMainWindow']>>
const event = { sender: window.webContents } as Electron.IpcMainInvokeEvent
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const decisionImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQcEgAAAFEAMELjZZCAAAAAElFTkSuQmCC', 'base64')
const screenshot = 'CleanShot 2026-10-08 at 0801 from Google Chrome with Example.png'

let scratch: string
let source: string
let healthy: string

function newHandle(emit: NativeListener) {
  return Object.assign(new EventEmitter(), { close: vi.fn(), emitChange: emit })
}
const handles = new Map<string, ReturnType<typeof newHandle>[]>()
const latest = (path: string) => handles.get(path)!.at(-1)!

function install(namedOnly = false, withHealthy = false) {
  const config = {
    captureSources: [{ path: source, namedOnly }, ...(withHealthy ? [{ path: healthy, namedOnly: false }] : [])]
  }
  return createCaptureSources({ readConfig: () => config, screenshotRootResolved: () => null }).install({
    appHandle: (channel, handler) => void handlers.set(channel, handler),
    getMainWindow: () => window,
    fromMainWindow: (sender) => sender === event.sender,
    fromAppWindow: () => true,
    archiveRoot: () => join(scratch, 'archive'),
    wellRootResolved: () => join(scratch, 'well'),
    writeConfig: async (patch) => {
      Object.assign(config, patch)
      return { ok: true }
    },
    broadcast: send,
    swThumb: () => null,
    pictureSearch: null,
    review: { filesChanged: vi.fn() } as unknown as InstallDeps['review'],
    retrainer: { noteAnswer: vi.fn() }
  })
}

function writeCapture(filename: string, bytes = image, folder = source) {
  const path = join(folder, filename)
  writeFileSync(path, bytes)
  const now = new Date()
  utimesSync(path, now, now)
}

function writePlaceholder(filename: string) {
  writeCapture(filename, Buffer.alloc(0))
  const path = join(source, filename)
  truncateSync(path, 16_384)
  const now = new Date()
  utimesSync(path, now, now)
  expect(statSync(path).blocks).toBe(0)
  return path
}

async function triageItems() {
  const { items }: { items: TriageItem[] } = await handlers.get('triage:list')!(event, '', 'all')
  return items
}

async function rows() {
  const items = await triageItems()
  return items.map(({ source, filename }) => [source, filename]).sort((a, b) => a[1].localeCompare(b[1]))
}

async function finishScan(count: number) {
  await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(count), { interval: 1, timeout: 250 })
  const result = await scan.mock.results[count - 1].value
  await vi.advanceTimersByTimeAsync(0)
  return result
}

async function queueBehindHealthyScan(filename: string, whileQueued: () => Promise<void>) {
  const release = Promise.withResolvers<void>()
  const blocker = join(healthy, 'blocker.png')
  writeCapture('blocker.png', image, healthy)
  ocrImage.mockImplementationOnce(async () => {
    await release.promise
    return ''
  })
  try {
    latest(healthy).emitChange('rename', 'blocker.png')
    await vi.advanceTimersByTimeAsync(1500)
    await vi.waitFor(() => expect(ocrImage).toHaveBeenCalledWith(join(scratch, 'archive'), blocker))
    latest(source).emitChange('rename', filename)
    await vi.advanceTimersByTimeAsync(1500)
    await vi.waitFor(() => expect(scan.mock.calls.at(-1)?.[2]).toBe(source))
    const queued: ReturnType<typeof scanTriageSource> = scan.mock.results.at(-1)!.value
    await whileQueued()
    return queued
  } finally {
    release.resolve()
    await Promise.allSettled(scan.mock.results.map(({ value }) => value))
  }
}

function folderStatus() {
  return (handlers.get('settings:capture-source-status')!(event) as CaptureFolderStatus[]).find((s) => s.path === source)?.exists
}

describe('capture sources through the watcher, scanner and Triage IPC', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(new Date('2026-11-29T09:00:00Z'))
    scratch = mkdtempSync(join(disk.realpathSync.native(tmpdir()), 'capture-watcher-'))
    source = join(scratch, 'source')
    healthy = join(scratch, 'healthy')
    mkdirSync(source)
    mkdirSync(healthy)
    mkdirSync(join(scratch, 'well'))
    scan.mockClear()
    send.mockReset()
    ocrImage.mockClear()
    download.mockClear()
    chooseFolder.mockReset()
    handles.clear()
    handlers.clear()
    vi.mocked(window.isVisible).mockReturnValue(true)
    watch.mockImplementation((path: string, _options, listener: NativeListener) => {
      const handle = newHandle(listener)
      handles.set(path, [...(handles.get(path) ?? []), handle])
      return handle
    })
  })

  afterEach(() => {
    app.emit('will-quit')
    app.removeAllListeners()
    vi.useRealTimers()
    vi.restoreAllMocks()
    rmSync(scratch, { recursive: true, force: true })
  })

  it('indexes an accepted event at the debounce without a focus or periodic scan', async () => {
    install(true)
    expect(watch).toHaveBeenCalledWith(source, { recursive: false, persistent: false }, expect.any(Function))
    writeCapture(screenshot)
    writeCapture('ordinary.png')
    latest(source).emitChange('rename', screenshot)
    await vi.advanceTimersByTimeAsync(1499)
    expect(scan).not.toHaveBeenCalled()
    expect(await rows()).toEqual([])

    await vi.advanceTimersByTimeAsync(1)
    expect(await finishScan(1)).toMatchObject({ indexed: 1, total: 1 })
    expect(scan.mock.calls[0][4]).toMatchObject({ namedOnly: true, onlyChanged: false, downloadRoot: source })
    expect(await rows()).toEqual([[source, screenshot]])
    expect(send.mock.calls.filter(([channel]) => channel === 'triage:changed')).toEqual([['triage:changed']])
  })

  it('skips a queued watcher scan before walking a removed source or opening its capture', async () => {
    install(false, true)
    const original = latest(source)
    writeCapture('queued.png')
    const capture = join(source, 'queued.png')
    const open = vi.spyOn(fs, 'open')
    const walk = vi.spyOn(disk, 'readdirSync')

    const result = await queueBehindHealthyScan('queued.png', async () => {
      expect(open.mock.calls.map(([path]) => path)).not.toContain(capture)
      expect(await rows()).toEqual([])
      expect(await handlers.get('settings:remove-capture-source')!(event, source)).toBe(true)
      expect(folderStatus()).toBeUndefined()
      expect(original.close).toHaveBeenCalledOnce()
    })

    expect(result).toEqual({ indexed: 0, total: 0, offline: 0, skipped: true })
    expect(walk.mock.calls.map(([path]) => path)).not.toContain(source)
    expect(open.mock.calls.map(([path]) => path)).not.toContain(capture)
    expect(await rows()).toEqual([[healthy, 'blocker.png']])
  })

  it.each(['succeeds', 'fails'])('drops an active download that %s after Settings removes its source', async (outcome) => {
    install()
    writeCapture('decision.png', decisionImage)
    latest(source).emitChange('rename', 'decision.png')
    await vi.advanceTimersByTimeAsync(1500)
    await finishScan(1)
    const [{ hash }] = await triageItems()
    expect(await handlers.get('triage:decide')!(event, hash, 'exclude')).toMatchObject({ state: 'excluded' })
    const well = join(scratch, 'well')
    const decision = await getTriageDecision(well, hash)

    // Equal fixture mtimes make the scanner process these four files in filename order.
    writeCapture('1-committed.png')
    const held = writePlaceholder('2-held.png')
    writeCapture('3-local.png')
    writePlaceholder('4-offline.png')
    const opened = vi.spyOn(fs, 'open')
    const started = Promise.withResolvers<string>()
    const release = Promise.withResolvers<void>()
    download.mockImplementationOnce(async (path: string) => {
      started.resolve(path)
      await release.promise
      if (outcome === 'fails') throw new Error('Invented late download failure')
      writeFileSync(path, image)
    })
    latest(source).emitChange('rename', '2-held.png')
    await vi.advanceTimersByTimeAsync(1500)
    const active = finishScan(2)
    try {
      expect(await Promise.race([started.promise, active.then(() => null)])).toBe(held)
      expect(await rows()).toEqual([[source, '1-committed.png'], [source, 'decision.png']])
      expect(await handlers.get('settings:remove-capture-source')!(event, source)).toBe(true)
      expect(folderStatus()).toBeUndefined()
      opened.mockClear()
    } finally {
      release.resolve()
      await active
    }

    expect(await active).toMatchObject({ skipped: true })
    expect(download.mock.calls.map(([path]) => path)).toEqual([held])
    expect(opened).not.toHaveBeenCalled()
    expect(await rows()).toEqual([[source, '1-committed.png'], [source, 'decision.png']])
    expect(await query(triageDb(well), 'SELECT * FROM download_backoff WHERE source = ?', [source])).toEqual([])
    expect(await getTriageDecision(well, hash)).toEqual(decision)
  })

  it('stops between files on same-path replacement and indexes the next events from both sources', async () => {
    const controller = install(false, true)
    const original = latest(source)
    const unchanged = latest(healthy)
    const committed = ['1-first.png', '2-second.png', '3-third.png']
    const sharedName = '4-shared-name.png'
    for (const name of [...committed, sharedName]) writeCapture(name)
    const opened = vi.spyOn(fs, 'open')
    const replaced = vi.fn()
    send.mockImplementation((channel: string, message?: unknown) => {
      if (channel !== 'triage:progress' || typeof message !== 'string' || !message.startsWith('processed 3/4')) return
      replaced()
      renameSync(source, join(scratch, 'former-folder'))
      mkdirSync(source)
      writeCapture(sharedName, decisionImage)
      writeCapture('5-new.png')
      writeCapture('healthy.png', image, healthy)
      controller.refreshWatchers()
      opened.mockClear()
      latest(source).emitChange('rename', '5-new.png')
      latest(healthy).emitChange('rename', 'healthy.png')
    })

    original.emitChange('rename', sharedName)
    await vi.advanceTimersByTimeAsync(1500)
    expect(await finishScan(1)).toMatchObject({ skipped: true })
    expect(replaced).toHaveBeenCalledOnce()
    expect(opened).not.toHaveBeenCalled()
    expect(await rows()).toEqual(committed.map((name) => [source, name]))
    expect(original.close).toHaveBeenCalledOnce()
    expect(latest(source)).not.toBe(original)
    expect(handles.get(healthy)).toEqual([unchanged])
    expect(unchanged.close).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1500)
    await finishScan(3)
    expect(scan.mock.calls.slice(1).map(([, , path]) => path).sort()).toEqual([healthy, source])
    expect(await rows()).toEqual([
      ...committed.map((name) => [source, name]),
      [source, sharedName], [source, '5-new.png'], [healthy, 'healthy.png']
    ])
    const replacementHash = createHash('sha256').update(decisionImage).digest('hex').slice(0, 12)
    expect(await triageItems()).toContainEqual(expect.objectContaining({
      source, filename: sharedName, hash: replacementHash
    }))
  })

  it('skips a queued watcher scan before reading or downloading from a replacement at the same path', async () => {
    const controller = install(false, true)
    const original = latest(source)
    const unchanged = latest(healthy)
    const walk = vi.spyOn(disk, 'readdirSync')
    const open = vi.spyOn(fs, 'open')
    const replacement = join(source, 'replacement.png')
    const placeholder = join(source, 'offline.png')
    writeCapture('queued.png')

    const result = await queueBehindHealthyScan('queued.png', async () => {
      expect(scan.mock.calls.at(-1)?.[4]).toMatchObject({ namedOnly: false, downloadRoot: source, onlyChanged: false })
      renameSync(source, join(scratch, 'former-folder'))
      mkdirSync(source)
      writeCapture('replacement.png')
      writeFileSync(placeholder, '')
      truncateSync(placeholder, 16384)
      expect(statSync(placeholder).blocks).toBe(0)
      controller.refreshWatchers()
      expect(folderStatus()).toBe(true)
      expect(original.close).toHaveBeenCalledOnce()
      expect(latest(source)).not.toBe(original)
      expect(handles.get(healthy)).toEqual([unchanged])
      expect(unchanged.close).not.toHaveBeenCalled()
    })

    expect(result).toEqual({ indexed: 0, total: 0, offline: 0, skipped: true })
    expect(walk.mock.calls.map(([path]) => path)).not.toContain(source)
    expect(open.mock.calls.map(([path]) => path)).not.toContain(replacement)
    expect(download).not.toHaveBeenCalled()
    expect(await rows()).toEqual([[healthy, 'blocker.png']])
  })

  it('indexes the replacement’s next event and an explicit scan while retaining the old decision', async () => {
    install(false, true)
    writeCapture('decided.png', decisionImage)
    latest(source).emitChange('rename', 'decided.png')
    await vi.advanceTimersByTimeAsync(1500)
    expect(await finishScan(1)).toMatchObject({ indexed: 1 })
    const [{ hash }] = await triageItems()
    expect(await handlers.get('triage:decide')!(event, hash, 'exclude')).toMatchObject({ state: 'excluded' })
    const well = join(scratch, 'well')
    const decision = await getTriageDecision(well, hash)
    expect(decision).toMatchObject({ state: 'excluded' })

    const replacement = join(scratch, 'replacement')
    mkdirSync(replacement)
    chooseFolder.mockResolvedValue({ canceled: false, filePaths: [replacement] })
    writeCapture('queued.png')
    const result = await queueBehindHealthyScan('queued.png', async () => {
      expect(await handlers.get('settings:replace-capture-source')!(event, source)).toEqual({ ok: true })
      expect(folderStatus()).toBeUndefined()
      await vi.waitFor(() => expect(scan.mock.calls.at(-1)?.[2]).toBe(replacement))
      expect(scan.mock.calls.at(-1)?.[4]).toMatchObject({ onlyChanged: true, downloadRoot: null })
    })
    expect(result).toMatchObject({ skipped: true })
    expect(await finishScan(4)).toMatchObject({ indexed: 0, total: 0 })
    expect(await rows()).toEqual([[healthy, 'blocker.png'], [source, 'decided.png']])

    writeCapture('replacement-event.png', image, replacement)
    latest(replacement).emitChange('rename', 'replacement-event.png')
    await vi.advanceTimersByTimeAsync(1500)
    expect(await finishScan(5)).toMatchObject({ indexed: 1, total: 1 })
    expect(scan.mock.calls.at(-1)?.[2]).toBe(replacement)
    expect(await rows()).toEqual([[healthy, 'blocker.png'], [source, 'decided.png'], [replacement, 'replacement-event.png']])

    writeCapture('manual.png', image, healthy)
    expect(await handlers.get('triage:scan')!(event)).toMatchObject({ ok: true, indexed: 1, total: 3 })
    expect(scan.mock.calls.slice(-2).map(([, , path]) => path)).toEqual([replacement, healthy])
    expect(await rows()).toEqual([
      [healthy, 'blocker.png'], [source, 'decided.png'], [healthy, 'manual.png'], [replacement, 'replacement-event.png']
    ])
    expect(await getTriageDecision(well, hash)).toEqual(decision)
    expect(await triageItems()).toContainEqual(expect.objectContaining({ source, filename: 'decided.png', hash, state: 'excluded' }))
  })

  it('recovers a silent screenshot after it settles and skips a subsequent unchanged listing', async () => {
    install(true)
    await vi.advanceTimersByTimeAsync(59_001)
    writeCapture(screenshot, image.subarray(0, 25))
    writeCapture('ordinary.png')
    await vi.advanceTimersByTimeAsync(999)
    expect(await finishScan(1)).toMatchObject({ indexed: 0, total: 0 })
    expect(scan.mock.calls[0][4]).toMatchObject({ namedOnly: true, onlyChanged: true, downloadRoot: null })
    expect(await rows()).toEqual([])
    expect(ocrImage).not.toHaveBeenCalled()

    writeCapture(screenshot)
    send.mockClear()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await finishScan(2)).toMatchObject({ indexed: 1, total: 1 })
    expect(await rows()).toEqual([[source, screenshot]])
    expect(send.mock.calls.filter(([channel]) => channel === 'triage:changed')).toEqual([['triage:changed']])

    send.mockClear()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await finishScan(3)).toMatchObject({ skipped: true })
    expect(send).not.toHaveBeenCalled()
    expect(ocrImage).toHaveBeenCalledOnce()
  })

  it.each(['watch error', 'same-path replacement'])('reattaches after a %s while the source stays readable', async (cause) => {
    vi.mocked(window.isVisible).mockReturnValue(false)
    install(false, true)
    const original = latest(source)
    const unchanged = latest(healthy)
    if (cause === 'watch error') {
      original.emit('error', new Error('invented watcher failure'))
    } else {
      renameSync(source, join(scratch, 'previous-source'))
      mkdirSync(source)
    }
    await vi.advanceTimersByTimeAsync(61_000)
    expect(folderStatus()).toBe(true)
    expect(send).not.toHaveBeenCalledWith('capture-sources:changed', expect.anything())
    expect(scan).not.toHaveBeenCalled()
    expect(original.close).toHaveBeenCalledOnce()
    expect(handles.get(source)).toHaveLength(2)
    expect(handles.get(healthy)).toEqual([unchanged])
    expect(unchanged.close).not.toHaveBeenCalled()

    writeCapture('resumed.png')
    latest(source).emitChange('rename', 'resumed.png')
    await vi.advanceTimersByTimeAsync(1500)
    expect(await finishScan(1)).toMatchObject({ indexed: 1 })
    expect(await rows()).toEqual([[source, 'resumed.png']])
    expect(send).toHaveBeenCalledWith('triage:changed')
  })

  it('retains existing rows when a folder disappears, recovers pre-watch files on focus and uses the new callback', async () => {
    install()
    writeCapture('retained.png')
    latest(source).emitChange('rename', 'retained.png')
    await vi.advanceTimersByTimeAsync(1500)
    await finishScan(1)

    vi.mocked(window.isVisible).mockReturnValue(false)
    const original = latest(source)
    const moved = join(scratch, 'moved-source')
    renameSync(source, moved)
    await vi.advanceTimersByTimeAsync(58_500)
    expect(folderStatus()).toBe(false)
    expect(send).toHaveBeenCalledWith('capture-sources:changed', [expect.objectContaining({ path: source, exists: false })])
    expect(original.close).toHaveBeenCalledOnce()
    expect(scan).toHaveBeenCalledOnce()
    expect(await rows()).toEqual([[source, 'retained.png']])

    renameSync(moved, source)
    writeCapture('before-watch.png')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(folderStatus()).toBe(true)
    expect(send).toHaveBeenCalledWith('capture-sources:changed', [expect.objectContaining({ path: source, exists: true })])
    expect(handles.get(source)).toHaveLength(2)
    expect(scan).toHaveBeenCalledOnce()
    expect(await rows()).toEqual([[source, 'retained.png']])

    vi.mocked(window.isVisible).mockReturnValue(true)
    app.emit('browser-window-focus', {}, window)
    expect(await finishScan(2)).toMatchObject({ indexed: 1, total: 2 })
    expect(await rows()).toEqual([[source, 'before-watch.png'], [source, 'retained.png']])

    writeCapture('new-event.png')
    latest(source).emitChange('rename', 'new-event.png')
    await vi.advanceTimersByTimeAsync(1500)
    expect(await finishScan(3)).toMatchObject({ indexed: 1, total: 3 })
    expect(await rows()).toEqual([[source, 'before-watch.png'], [source, 'new-event.png'], [source, 'retained.png']])
  })
})
