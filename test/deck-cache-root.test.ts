import { mkdirSync, mkdtempSync, readFileSync, renameSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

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
