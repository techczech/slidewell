import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { archiveResults, listDecks } from '../src/main/archive'
import type { AppHandle } from '../src/main/app-handle'
import { invalidateDeckMeta } from '../src/main/deckmeta'
import { cancelIngest, runIngest } from '../src/main/ingest'
import { install } from '../src/main/others-library-ipc'

vi.mock('../src/main/archive', () => ({
  archiveResults: vi.fn(),
  listDecks: vi.fn(),
  searchImages: vi.fn(async () => [])
}))
vi.mock('../src/main/deckmeta', () => ({ invalidateDeckMeta: vi.fn() }))
vi.mock('fs', async (loadOriginal) => {
  const fs = await loadOriginal<typeof import('fs')>()
  return { ...fs, rmSync: vi.fn(fs.rmSync) }
})

async function failRemovalOnce(name: string, beforeFailure?: () => void) {
  const fs = await vi.importActual<typeof import('fs')>('fs')
  vi.mocked(rmSync).mockImplementation((path, options) => {
    if (basename(String(path)) !== name) return fs.rmSync(path, options)
    vi.mocked(rmSync).mockRestore()
    beforeFailure?.()
    throw new Error('simulated removal failure')
  })
}

const scratch: string[] = []
afterEach(() => {
  vi.mocked(rmSync).mockRestore()
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.clearAllMocks()
})

const fakePython = join(__dirname, 'fixtures', 'others-library-python.sh')

function fixture(overlap = false, onRebuild?: (line: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'sw-others-ipc-'))
  scratch.push(root)
  const personal = join(root, 'personal')
  let currentPersonal = personal
  const others = overlap ? join(personal, 'others') : join(root, 'others')
  const matching = join(others, 'extracted', 'matching')
  const kept = join(others, 'extracted', 'kept')
  const personalDeck = join(personal, 'extracted', 'matching')
  for (const dir of [matching, kept, personalDeck, join(others, 'registry')]) mkdirSync(dir, { recursive: true })
  const marker = join(personalDeck, 'original.txt')
  writeFileSync(marker, 'unchanged')
  const handlers = new Map<string, Parameters<AppHandle>[1]>()
  const showMessageBox = vi.fn(async () => ({ response: 1, checkboxChecked: false }))
  const archiveAvailable = vi.fn(() => true)
  install({
    appHandle: (channel, handler) => void handlers.set(channel, handler),
    dialog: { showMessageBox, showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
    archiveRoot: () => currentPersonal,
    archiveAvailable,
    othersArchiveRootResolved: () => others,
    othersArchiveAvailable: () => existsSync(join(others, 'registry')),
    readConfig: () => ({}),
    writeConfig: vi.fn(),
    cacheDir: () => root,
    python: () => fakePython,
    sendConvertLine: onRebuild ?? vi.fn()
  })
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!({} as IpcMainInvokeEvent, ...args)
  return { root, personal, others, matching, kept, marker, archiveAvailable, showMessageBox, invoke, setPersonal: (path: string) => { currentPersonal = path } }
}

describe("Others' Library IPC", () => {
  it('removes only the matching deck from the Others root after confirmation', async () => {
    const { others, matching, kept, marker, showMessageBox, invoke } = fixture()
    vi.mocked(listDecks).mockResolvedValue([{ id: 'matching' }, { id: 'kept' }] as Awaited<ReturnType<typeof listDecks>>)
    vi.mocked(archiveResults).mockResolvedValue([{ representative: { deck: 'matching' }, members: [] }] as Awaited<ReturnType<typeof archiveResults>>)

    await expect(invoke('others:delete-matching', 'lesson', { owner: 'mine', library: 'all' })).resolves.toEqual({ ok: true, deleted: 1 })
    expect(archiveResults).toHaveBeenCalledWith(others, expect.any(String), 'lesson', { owner: 'all', library: 'others' })
    expect(showMessageBox).toHaveBeenCalledWith(expect.objectContaining({ buttons: ['Cancel', 'Delete 1'], defaultId: 0, cancelId: 0 }))
    expect(existsSync(matching)).toBe(false)
    expect(existsSync(kept)).toBe(true)
    expect(existsSync(marker)).toBe(true)
  })

  it('refuses to clear overlapping roots before asking for confirmation', async () => {
    const { matching, kept, marker, showMessageBox, invoke } = fixture(true)

    await expect(invoke('settings:clear-others-library')).resolves.toEqual({ ok: false })
    expect(showMessageBox).not.toHaveBeenCalled()
    expect(existsSync(matching)).toBe(true)
    expect(existsSync(kept)).toBe(true)
    expect(existsSync(marker)).toBe(true)
  })
})

describe.each(['settings:clear-others-library', 'others:delete-matching'])('%s confirmation', (channel) => {
  it('refuses a same-path replacement after the confirmation opens', async () => {
    const { others, showMessageBox, invoke } = fixture()
    vi.mocked(listDecks).mockResolvedValue([{ id: 'matching' }] as Awaited<ReturnType<typeof listDecks>>)
    const prior = others + '-before-confirmation'
    const relative = join('extracted', 'matching', 'only-copy.txt')
    writeFileSync(join(others, relative), 'approved library')
    showMessageBox.mockImplementationOnce(async () => {
      renameSync(others, prior)
      mkdirSync(join(others, 'extracted', 'matching'), { recursive: true })
      writeFileSync(join(others, relative), 'replacement library')
      return { response: 1, checkboxChecked: false }
    })

    await expect(invoke(channel, '', {})).resolves.toMatchObject({ ok: false })
    expect(readFileSync(join(prior, relative), 'utf8')).toBe('approved library')
    expect(readFileSync(join(others, relative), 'utf8')).toBe('replacement library')
    expect(showMessageBox).toHaveBeenCalledTimes(1)
  })
})

describe.each(['settings:clear-others-library', 'others:delete-matching'])('%s authority', (channel) => {
  it('refuses if the personal archive is repointed to the approved directory', async () => {
    const { others, matching, showMessageBox, invoke, setPersonal } = fixture()
    vi.mocked(listDecks).mockResolvedValue([{ id: 'matching' }] as Awaited<ReturnType<typeof listDecks>>)
    const marker = join(matching, 'original.txt')
    writeFileSync(marker, 'now in the personal archive')
    showMessageBox.mockImplementationOnce(async () => {
      setPersonal(others)
      return { response: 1, checkboxChecked: false }
    })

    await expect(invoke(channel, '', {})).resolves.toMatchObject({ ok: false })
    expect(readFileSync(marker, 'utf8')).toBe('now in the personal archive')
    expect(showMessageBox).toHaveBeenCalledTimes(1)
  })
})

it("clears a stable Others' Library and its cached index even without the engine", async () => {
  const { root, others, matching, kept, marker, archiveAvailable, invoke } = fixture()
  archiveAvailable.mockReturnValue(false)

  await expect(invoke('settings:clear-others-library')).resolves.toEqual({ ok: true })
  expect(existsSync(matching)).toBe(false)
  expect(existsSync(kept)).toBe(false)
  expect(existsSync(join(others, 'registry'))).toBe(false)
  expect(readFileSync(marker, 'utf8')).toBe('unchanged')
  expect(invalidateDeckMeta).toHaveBeenCalledWith(root)
})

it.each(['extracted', 'registry', 'media-store'])('Clear recovers on retry after a failure removing %s', async (folder) => {
  const { others, marker, archiveAvailable, invoke } = fixture()
  archiveAvailable.mockReturnValue(false)
  mkdirSync(join(others, 'media-store'))
  await failRemovalOnce(folder)
  await expect(invoke('settings:clear-others-library')).resolves.toEqual({ ok: false, reason: 'incomplete' })
  await expect(invoke('settings:clear-others-library')).resolves.toEqual({ ok: true })
  for (const sub of ['extracted', 'registry', 'media-store']) expect(existsSync(join(others, sub))).toBe(false)
  expect(readFileSync(marker, 'utf8')).toBe('unchanged')
})

it.each(['matching', 'media-store'])('rebuilds after failing to remove %s and retries against surviving manifests', async (folder) => {
  const onLine = vi.fn()
  const { others, matching, kept, showMessageBox, invoke } = fixture(false, onLine)
  const extracted = join(others, 'extracted')
  const media = join(others, 'media-store')
  const registry = join(others, 'registry')
  mkdirSync(media)
  writeFileSync(join(registry, 'old-index'), 'stale')
  const targets = ['first', 'matching', 'last']
  for (const id of [...targets, 'kept']) {
    mkdirSync(join(extracted, id), { recursive: true })
    writeFileSync(join(extracted, id, 'presentation.json'), '{}')
  }
  // Repeat the same filter. A deck with no manifest no longer appears in the list.
  vi.mocked(listDecks).mockImplementation(async () => targets
    .filter(id => existsSync(join(extracted, id, 'presentation.json')))
    .map(id => ({ id })) as Awaited<ReturnType<typeof listDecks>>)
  await failRemovalOnce(folder, () => {
    if (folder === 'matching') rmSync(join(matching, 'presentation.json'))
  })

  const remove = () => invoke('others:delete-matching', '', { deck: 'target' })
  await expect(remove()).resolves.toEqual({ ok: false, reason: 'incomplete' })
  expect(onLine).toHaveBeenCalledWith(expect.stringContaining('Rebuild slide & image index'))
  expect(onLine).toHaveBeenCalledWith(expect.stringContaining('✓ done'))
  expect(existsSync(join(registry, 'old-index'))).toBe(false)
  expect(existsSync(registry)).toBe(true)
  expect(existsSync(media)).toBe(folder === 'media-store')
  expect(existsSync(matching)).toBe(folder === 'matching')
  for (const id of ['first', 'last']) expect(existsSync(join(extracted, id))).toBe(false)
  expect(existsSync(join(kept, 'presentation.json'))).toBe(true)
  await expect(remove()).resolves.toEqual({ ok: false, deleted: 0 })
  expect(listDecks).toHaveBeenCalledTimes(2)
  expect(showMessageBox).toHaveBeenCalledTimes(1)
})

it.each(['before', 'during'])('keeps both decks and their index if the engine goes offline %s confirmation', async (when) => {
  const { others, matching, kept, archiveAvailable, showMessageBox, invoke } = fixture()
  vi.mocked(listDecks).mockResolvedValue([{ id: 'matching' }] as Awaited<ReturnType<typeof listDecks>>)
  const index = join(others, 'registry', 'slides.db')
  writeFileSync(index, 'original index')
  mkdirSync(join(others, 'media-store'))
  if (when === 'before') archiveAvailable.mockReturnValue(false)
  else showMessageBox.mockImplementationOnce(async () => {
    archiveAvailable.mockReturnValue(false)
    return { response: 1, checkboxChecked: false }
  })

  await expect(invoke('others:delete-matching', '', {})).resolves.toEqual({ ok: false, deleted: 0, reason: 'engine' })
  expect(showMessageBox).toHaveBeenCalledTimes(when === 'before' ? 0 : 1)
  expect(existsSync(matching)).toBe(true)
  expect(existsSync(kept)).toBe(true)
  expect(readFileSync(index, 'utf8')).toBe('original index')
  expect(existsSync(join(others, 'media-store'))).toBe(true)
  expect(invalidateDeckMeta).not.toHaveBeenCalled()
})

it.each([false, true])('ignores stray files when deleting the last decks (engine available: %s)', async (available) => {
  const { others, matching, kept, archiveAvailable, showMessageBox, invoke } = fixture()
  archiveAvailable.mockReturnValue(available)
  writeFileSync(join(others, 'extracted', '.DS_Store'), 'unrelated')
  vi.mocked(listDecks).mockResolvedValue([{ id: 'matching' }, { id: 'kept' }] as Awaited<ReturnType<typeof listDecks>>)
  await expect(invoke('others:delete-matching', '', {})).resolves.toEqual({ ok: true, deleted: 2 })
  for (const path of [matching, kept, join(others, 'registry')]) expect(existsSync(path)).toBe(false)
  expect(showMessageBox).toHaveBeenCalledTimes(1)
})

it.each(['running', 'finished'])('refuses Clear if an import started during confirmation (%s)', async (state) => {
  const { personal, others, matching, kept, showMessageBox, invoke } = fixture()
  let pipeline: ReturnType<typeof runIngest> | undefined
  showMessageBox.mockImplementationOnce(async () => {
    pipeline = runIngest({ engineRoot: personal, dataRoot: others, python: fakePython, mode: 'path', targetPath: 'new.pptx' }, vi.fn())
    if (state === 'finished') await pipeline
    return { response: 1, checkboxChecked: false }
  })
  const result = await invoke('settings:clear-others-library')
  await expect(pipeline).resolves.toEqual({ ok: true })
  expect(result).toMatchObject(state === 'running' ? { ok: false, reason: 'import' } : { ok: false, changed: true })
  for (const path of [matching, kept, join(others, 'registry')]) expect(existsSync(path)).toBe(true)
})

// A re-import of a same-named PowerPoint rewrites presentation.json inside the existing folder, so
// the folder's own identity stays the same; a sync can swap the whole folder.
it.each(['re-imported in place', 'swapped for another folder'])('deletes nothing when a shortlisted deck is %s while the dialog is open', async (how) => {
  const { others, matching, kept, showMessageBox, invoke } = fixture()
  vi.mocked(listDecks).mockResolvedValue([{ id: 'matching' }, { id: 'kept' }] as Awaited<ReturnType<typeof listDecks>>)
  for (const deck of [matching, kept]) writeFileSync(join(deck, 'presentation.json'), 'reviewed deck')
  showMessageBox.mockImplementationOnce(async () => {
    if (how.startsWith('swapped')) {
      renameSync(matching, join(others, 'moved-away'))
      mkdirSync(matching)
    }
    writeFileSync(join(matching, 'presentation.json'), 'a different deck')
    return { response: 1, checkboxChecked: false }
  })

  await expect(invoke('others:delete-matching', '', {})).resolves.toEqual({ ok: false, deleted: 0, changed: true })
  expect(readFileSync(join(matching, 'presentation.json'), 'utf8')).toBe('a different deck')
  expect(readFileSync(join(kept, 'presentation.json'), 'utf8')).toBe('reviewed deck')
  expect(existsSync(join(others, 'registry'))).toBe(true)
})

it('does not follow the decks folder when it is swapped for a link while the dialog is open', async () => {
  const { others, showMessageBox, invoke } = fixture()
  vi.mocked(listDecks).mockResolvedValue([{ id: 'matching' }] as Awaited<ReturnType<typeof listDecks>>)
  const extracted = join(others, 'extracted')
  const moved = join(others, 'moved-away')
  writeFileSync(join(extracted, 'matching', 'presentation.json'), 'only copy')
  showMessageBox.mockImplementationOnce(async () => {
    renameSync(extracted, moved)
    symlinkSync(moved, extracted)
    return { response: 1, checkboxChecked: false }
  })

  await expect(invoke('others:delete-matching', '', {})).resolves.toEqual({ ok: false, deleted: 0, changed: true })
  expect(readFileSync(join(moved, 'matching', 'presentation.json'), 'utf8')).toBe('only copy')
})

it('refuses, rather than fails, when a shortlisted deck becomes a plain file while the dialog is open', async () => {
  const { others, matching, kept, showMessageBox, invoke } = fixture()
  vi.mocked(listDecks).mockResolvedValue([{ id: 'matching' }, { id: 'kept' }] as Awaited<ReturnType<typeof listDecks>>)
  showMessageBox.mockImplementationOnce(async () => {
    renameSync(matching, join(others, 'moved-away'))
    writeFileSync(matching, 'a file')
    return { response: 1, checkboxChecked: false }
  })

  await expect(invoke('others:delete-matching', '', {})).resolves.toEqual({ ok: false, deleted: 0, changed: true })
  expect(readFileSync(matching, 'utf8')).toBe('a file')
  expect(existsSync(kept)).toBe(true)
})

it.each(['..', '../registry', 'kept/nested'])('refuses before asking when a deck id is the path %s', async (id) => {
  const { others, kept, showMessageBox, invoke } = fixture()
  vi.mocked(listDecks).mockResolvedValue([{ id }] as Awaited<ReturnType<typeof listDecks>>)
  mkdirSync(join(kept, 'nested'))

  await expect(invoke('others:delete-matching', '', {})).resolves.toEqual({ ok: false, deleted: 0 })
  expect(showMessageBox).not.toHaveBeenCalled()
  expect(existsSync(join(kept, 'nested'))).toBe(true)
  expect(existsSync(join(others, 'registry'))).toBe(true)
})

it('keeps the entire shortlist when an import overwrites media before saving presentation.json', async () => {
  const { others, matching, kept, showMessageBox, invoke } = fixture()
  vi.mocked(listDecks).mockResolvedValue([{ id: 'kept' }, { id: 'matching' }] as Awaited<ReturnType<typeof listDecks>>)
  for (const deck of [matching, kept]) writeFileSync(join(deck, 'presentation.json'), 'reviewed deck')
  const media = join(matching, 'media', 'matching')
  mkdirSync(media, { recursive: true })
  const image = join(media, 'slide_1_2.png')
  writeFileSync(image, 'old image')
  mkdirSync(join(others, 'media-store'))
  showMessageBox.mockImplementationOnce(async () => {
    writeFileSync(image, 'partially imported image')
    return { response: 1, checkboxChecked: false }
  })

  await expect(invoke('others:delete-matching', '', {})).resolves.toEqual({ ok: false, deleted: 0, changed: true })
  expect(readFileSync(image, 'utf8')).toBe('partially imported image')
  expect(readFileSync(join(matching, 'presentation.json'), 'utf8')).toBe('reviewed deck')
  expect(readFileSync(join(kept, 'presentation.json'), 'utf8')).toBe('reviewed deck')
  expect(existsSync(join(others, 'registry'))).toBe(true)
  expect(existsSync(join(others, 'media-store'))).toBe(true)
})

it.each(['completed', 'cancelled', 'failed', 'threw'])('blocks deletion during import and releases it afterwards (%s)', async (outcome) => {
  const { personal, others, matching, showMessageBox, invoke } = fixture()
  vi.mocked(listDecks).mockResolvedValue([{ id: 'matching' }] as Awaited<ReturnType<typeof listDecks>>)
  const pipeline = runIngest({
    engineRoot: personal, dataRoot: others, python: fakePython, mode: 'path', targetPath: outcome + '.pptx'
  }, () => {
    if (outcome === 'threw') throw new Error('pipeline interrupted')
  })
  // Invoke before yielding to the child process, so even a fast exit cannot race the check.
  const blocked = invoke('others:delete-matching', '', {})
  const clear = invoke('settings:clear-others-library')
  if (outcome === 'cancelled') cancelIngest()
  if (outcome === 'threw') await expect(pipeline).rejects.toThrow('pipeline interrupted')
  else await expect(pipeline).resolves.toEqual({ ok: outcome === 'completed' })

  await expect(blocked).resolves.toEqual({ ok: false, deleted: 0, reason: 'import' })
  await expect(clear).resolves.toMatchObject({ ok: false, reason: 'import' })
  expect(showMessageBox).not.toHaveBeenCalled()
  expect(existsSync(matching)).toBe(true)
  await expect(invoke('others:delete-matching', '', {})).resolves.toEqual({ ok: true, deleted: 1 })
  expect(existsSync(matching)).toBe(false)
})

it('blocks a second delete and Clear during the first delete’s rebuild and releases them afterwards', async () => {
  let second: unknown
  let clear: unknown
  const { matching, kept, showMessageBox, invoke } = fixture(false, (line) => {
    if (line.includes('Rebuild slide & image index')) {
      second = invoke('others:delete-matching', '', {})
      clear = invoke('settings:clear-others-library')
    }
  })
  vi.mocked(listDecks)
    .mockResolvedValueOnce([{ id: 'matching' }] as Awaited<ReturnType<typeof listDecks>>)
    .mockResolvedValue([{ id: 'kept' }] as Awaited<ReturnType<typeof listDecks>>)

  await expect(invoke('others:delete-matching', '', {})).resolves.toEqual({ ok: true, deleted: 1 })
  await expect(second).resolves.toEqual({ ok: false, deleted: 0, reason: 'reindex' })
  await expect(clear).resolves.toMatchObject({ ok: false, reason: 'reindex' })
  expect(showMessageBox).toHaveBeenCalledTimes(1)
  expect(existsSync(matching)).toBe(false)
  expect(existsSync(kept)).toBe(true)
  await expect(invoke('others:delete-matching', '', {})).resolves.toEqual({ ok: true, deleted: 1 })
  expect(existsSync(kept)).toBe(false)
})

it('warns when the engine fails after deletion has already begun', async () => {
  const { root, matching, kept, showMessageBox, invoke } = fixture(false, () => { throw new Error('engine stopped') })
  vi.mocked(listDecks).mockResolvedValue([{ id: 'matching' }] as Awaited<ReturnType<typeof listDecks>>)
  await expect(invoke('others:delete-matching', '', {})).resolves.toEqual({ ok: true, deleted: 1 })
  expect(existsSync(matching)).toBe(false)
  expect(existsSync(kept)).toBe(true)
  expect(invalidateDeckMeta).toHaveBeenCalledWith(root)
  expect(showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('search index') }))
})

it('reports an uncheckable shortlist before confirmation instead of saying nothing matched', async () => {
  const { matching, kept, showMessageBox, invoke } = fixture()
  vi.mocked(listDecks).mockResolvedValue([{ id: 'matching' }] as Awaited<ReturnType<typeof listDecks>>)
  symlinkSync(kept, join(matching, 'media'))
  await expect(invoke('others:delete-matching', '', {})).resolves.toEqual({ ok: false, deleted: 0, reason: 'unchecked' })
  expect(showMessageBox).not.toHaveBeenCalled()
  expect(existsSync(matching)).toBe(true)
  expect(existsSync(kept)).toBe(true)
})
