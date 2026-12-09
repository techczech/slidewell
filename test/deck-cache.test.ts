import { mkdirSync, mkdtempSync, readFileSync, renameSync, utimesSync, writeFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi, afterEach, describe } from 'vitest'
import { categoryList, deckMatchesSubstring, loadDeckMeta, setOwnerNames } from '../src/main/deckmeta'

describe('deck-cache-root', () => {
it('rebuilds the deck index when a different extracted folder takes its path', async () => {
  const root = mkdtempSync(join(tmpdir(), 'deck-cache-root-'))
  const cache = join(root, 'cache')
  const extracted = join(root, 'extracted')
  const time = new Date('2026-10-08T12:00:00Z')
  const makeDeck = (title: string): void => {
    const deck = join(extracted, 'same-deck')
    mkdirSync(deck, { recursive: true })
    const record = join(deck, 'presentation.json')
    writeFileSync(record, JSON.stringify({ metadata: { title } }))
    utimesSync(record, time, time)
  }
  makeDeck('Earlier generated deck')
  const first = await import('../src/main/deckmeta')
  expect(first.loadDeckMeta(root, cache)['same-deck'].title).toBe('Earlier generated deck')

  renameSync(extracted, join(root, 'earlier-extracted'))
  makeDeck('Replacement generated deck')

  vi.resetModules()
  const diskReader = await import('../src/main/deckmeta')
  expect(diskReader.loadDeckMeta(root, cache)['same-deck'].title).toBe('Replacement generated deck')
  expect(first.loadDeckMeta(root, cache)['same-deck'].title).toBe('Replacement generated deck')
})


it('rebuilds an unbound earlier cache and reads a bound cache for the same directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'deck-cache-version-'))
  const cache = join(root, 'cache')
  const extracted = join(root, 'extracted')
  const deck = join(extracted, 'first')
  mkdirSync(cache)
  mkdirSync(deck, { recursive: true })
  const source = join(deck, 'presentation.json')
  const bytes = JSON.stringify({ metadata: { title: 'Generated original' } })
  writeFileSync(source, bytes)
  const file = join(cache, 'deck-meta-cache.json')
  writeFileSync(file, JSON.stringify({ version: 4, archiveRoot: root, newestMtimeMs: 9e12, index: { first: {} } }))

  vi.resetModules()
  const first = await import('../src/main/deckmeta')
  expect(first.loadDeckMeta(root, cache).first.title).toBe('Generated original')
  expect(readFileSync(source, 'utf8')).toBe(bytes)
  const rebuilt = JSON.parse(readFileSync(file, 'utf8'))
  expect(rebuilt).toMatchObject({ version: 5, extractedIdentity: expect.any(String) })

  rebuilt.index.first.title = 'Exact stored cache result'
  writeFileSync(file, JSON.stringify(rebuilt))
  vi.resetModules()
  const cold = await import('../src/main/deckmeta')
  expect(cold.loadDeckMeta(root, cache).first.title).toBe('Exact stored cache result')
  expect(readFileSync(source, 'utf8')).toBe(bytes)
})
})

describe('deck-metadata-shape', () => {
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sw-deck-shape-'))
  const archive = join(root, 'archive'), cache = join(root, 'cache')
  dirs.push(root)
  mkdirSync(cache)
  setOwnerNames(['Fixture'])
  const deck = (id: string, metadata: unknown) => {
    const folder = join(archive, 'extracted', id)
    mkdirSync(folder, { recursive: true })
    const filename = join(folder, 'presentation.json')
    const raw = JSON.stringify({ metadata })
    writeFileSync(filename, raw)
    return { filename, raw }
  }
  const extractedIdentity = (): string => {
    const info = statSync(join(archive, 'extracted'), { bigint: true })
    return `${info.dev}:${info.ino}`
  }
  return { archive, cache, deck, extractedIdentity }
}

it('uses the readable decks if one presentation carries non-text metadata fields', () => {
  const { archive, cache, deck } = fixture()
  const malformed = deck('damaged', { title: 17, created_date: {}, category: [], source_path: false })
  deck('readable', { title: 'Generated lesson', category: 'Generated category' })
  const index = loadDeckMeta(archive, cache)
  expect(index.damaged.title).toBe('damaged')
  expect(index.readable.title).toBe('Generated lesson')
  expect(categoryList(index)).toEqual([{ category: 'Generated category', count: 1 }])
  expect(readFileSync(malformed.filename, 'utf8')).toBe(malformed.raw)
})

it.each([null, { readable: { title: 3, filename: null } }])('rebuilds a malformed cached metadata index (%j)', (index) => {
  const { archive, cache, deck, extractedIdentity } = fixture()
  deck('readable', { title: 'Generated lesson', source_file: 'invented.pptx' })
  writeFileSync(join(cache, 'deck-meta-cache.json'), JSON.stringify({
    version: 5, extractedIdentity: extractedIdentity(), newestMtimeMs: 9e12, archiveRoot: archive, owners: '["fixture"]', index
  }))
  const readable = loadDeckMeta(archive, cache)
  expect(readable).not.toBeNull()
  expect(deckMatchesSubstring(readable.readable, 'readable', 'invented')).toBe(true)
  expect(readable.readable.title).toBe('Generated lesson')
})

it('retains a readable bound cache and its existing ownership and date fields', () => {
  const { archive, cache, deck, extractedIdentity } = fixture()
  deck('readable', { title: 'Generated source title' })
  const filename = join(cache, 'deck-meta-cache.json')
  const cachedDeck = {
    title: 'Generated cached title', date: '2026-05-06', dateSource: 'created', created: '2026-05-06',
    modified: null, filename: 'invented.pptx', sourcePath: '', ownership: 'mine', author: 'Fixture', category: 'Example'
  }
  const content = JSON.stringify({ version: 5, extractedIdentity: extractedIdentity(), newestMtimeMs: 9e12, archiveRoot: archive, owners: '["fixture"]', index: { readable: cachedDeck } }, null, 2)
  writeFileSync(filename, content)
  expect(loadDeckMeta(archive, cache)).toEqual({ readable: cachedDeck })
  expect(readFileSync(filename, 'utf8')).toBe(content)
})
})
