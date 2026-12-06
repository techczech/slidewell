import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { categoryList, deckMatchesSubstring, loadDeckMeta, setOwnerNames } from '../src/main/deckmeta'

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
