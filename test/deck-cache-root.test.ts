import { mkdirSync, mkdtempSync, renameSync, utimesSync, writeFileSync } from 'node:fs'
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
