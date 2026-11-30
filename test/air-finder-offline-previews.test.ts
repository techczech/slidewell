import { chromium } from 'playwright'
import { expect, test } from 'vitest'
import { fixtureService } from './support/finder-service'
import { useFinderModules } from './support/finder-offline-browser'

test('the finder serves the browser preview catalogue as a static module', async () => {
  const host = await fixtureService()
  try {
    const response = await host.request('/finder-preview-catalogue.js')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toMatch(/^text\/javascript/)
  } finally {
    await host.close()
  }
})

test.skipIf(process.env.SLIDEWELL_FINDER_DOM !== '1')('the finder keeps only checked metadata and fetched previews in a bounded browser catalogue', async () => {
  const host = await fixtureService()
  try {
    const browser = await chromium.launch({ headless: true })
    try {
      const page = await browser.newPage({ acceptDownloads: true })
      await useFinderModules(page)
      await page.goto(host.base)
      await page.getByRole('searchbox').fill('lantern')
      await page.getByRole('button', { name: 'Search', exact: true }).click()
      await page.getByRole('button', { name: /Lantern survey 1.1/ }).click()
      await page.waitForFunction(() => document.querySelector<HTMLImageElement>('#preview')!.naturalWidth > 0)
      const [download] = await Promise.all([
        page.waitForEvent('download'), page.getByRole('button', { name: 'Download slide render' }).click()
      ])
      expect(download.suggestedFilename()).toMatch(/^slidewell-/)
      await page.reload()

      const result = await page.evaluate(async () => {
        const asset = '/finder-preview-catalogue.js'
        const { previewCatalogue, PREVIEW_BUDGET } = await window.importFinderAsset(asset)
        const cache = previewCatalogue()
        const library = await (await fetch('/api/library')).json()
        const original = await cache.list(library.libraryId)
        const first = original.find((row) => row.item.title === 'Lantern survey 1.1')
        if (!first) throw new Error('The selected result was not kept across reload')
        const { item } = first
        const { items } = await (await fetch('/api/search?mode=words&q=lantern')).json()
        const live = items.find((entry) => entry.itemId === item.itemId)
        const other = { ...library, libraryId: 'another-library' }
        await cache.remember(other, [{ ...live, libraryId: other.libraryId }], first.cachedAt)
        const otherCopy = await cache.list(other.libraryId)
        const base = { ...live, libraryId: 'eviction-fixture', itemId: 'a' }
        const evictionLibrary = { ...library, libraryId: base.libraryId }
        const tied = [base, { ...base, itemId: 'b' }]
        // Isolate the equal-age pair after checking reload and partitioning.
        await previewCatalogue({ budget: 0 }).remember(evictionLibrary, [])
        await cache.remember(evictionLibrary, tied, first.cachedAt + 1)
        const budget = Math.max(...(await cache.list(evictionLibrary.libraryId)).map((row) => row.bytes))
        const small = previewCatalogue({ budget })
        await small.remember(evictionLibrary, tied, first.cachedAt + 1)
        const survivors = await small.list(evictionLibrary.libraryId)
        return {
          budget: PREVIEW_BUDGET, item, preview: first.preview?.type, previewSize: first.preview?.size,
          cachedAt: first.cachedAt,
          keys: Object.keys(first), other: otherCopy.map((row) => row.item.libraryId),
          survivors: survivors.map((row) => row.item.itemId)
        }
      })
      expect(result).toMatchObject({
        budget: 256 * 1024 * 1024, preview: 'image/webp',
        item: { libraryId: 'fixture-library', indexGeneration: expect.any(String), sourceRevision: expect.any(String) },
        cachedAt: expect.any(Number), other: ['another-library'], survivors: ['b']
      })
      expect(result.item).not.toHaveProperty('ref')
      expect(result.previewSize).toBeLessThan(64 * 1024)
      expect(result.keys.sort()).toEqual(['bytes', 'cachedAt', 'item', 'key', 'preview', 'used'])
    } finally {
      await browser.close()
    }
  } finally {
    await host.close()
  }
}, 60_000)
