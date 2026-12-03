import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type Route } from 'playwright'
import { expect, test } from 'vitest'
import { fixtureService } from './support/finder-service'
import { snapshotFinderStorage, useFinderModules } from './support/finder-offline-browser'

test('the offline shell worker is served as JavaScript without caching its HTTP response', async () => {
  const host = await fixtureService()
  try {
    const worker = await host.request('/finder-offline-shell.js')
    expect(worker.status).toBe(200)
    expect(worker.headers.get('Content-Type')).toMatch(/^text\/javascript/)
    expect(worker.headers.get('Cache-Control')).toBe('no-store')
  } finally {
    await host.close()
  }
})

test.skipIf(process.env.SLIDEWELL_FINDER_DOM !== '1')('the real search uses the same-library snapshot across offline reload and returns to live results on reconnect', async () => {
  const host = await fixtureService()
  try {
    const browser = await chromium.launch({ headless: true })
    try {
      const context = await browser.newContext({ acceptDownloads: true })
      await useFinderModules(context)
      const page = await context.newPage()
      const search = async (text: string) => {
        await page.getByRole('searchbox').fill(text)
        await page.getByRole('button', { name: 'Search', exact: true }).click()
      }
      await page.goto(host.base)
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
      await search('lantern')
      await page.getByRole('button', { name: /Lantern survey 1.1/ }).click()
      await page.waitForFunction(() => document.querySelector<HTMLImageElement>('#preview')!.naturalWidth > 0)
      const source = await page.evaluate(async () => {
        const asset = '/finder-preview-catalogue.js'
        const packsAsset = '/finder-pinned-packs.js'
        const { previewCatalogue } = await window.importFinderAsset(asset)
        const { pinPack } = await window.importFinderAsset(packsAsset)
        const cache = previewCatalogue()
        const library = await (await fetch('/api/library')).json()
        const { items } = await (await fetch('/api/search?mode=words&q=lantern')).json()
        const first = items.find((item) => item.title === 'Lantern survey 1.1')
        const other = { ...library, libraryId: 'other-library' }
        await cache.remember(other, [{ ...first, libraryId: other.libraryId, title: 'Another lantern' }])
        const pinned = items.find((item) => item.corpusId === 'well')
        await pinPack({ libraryId: library.libraryId, item: pinned, operationId: 'offline-use', budget: 1024 * 1024 })
        return first
      })
      // Keep API transport unavailable across the service-worker navigation as well.
      await page.route('**/api/**', (route) => route.abort('internetdisconnected'))
      await context.setOffline(true)
      await page.reload()
      await page.waitForFunction(() => document.querySelector<HTMLOptionElement>('option[value=meaning]')?.disabled)
      await page.getByLabel('Match').waitFor()
      await search('"lantern survey"')
      await page.getByRole('button', { name: /Lantern survey 1.1/ }).click()
      expect(await page.locator('#source').textContent()).toContain(source.source)
      expect(await page.locator('#source').textContent()).toContain('Cached')
      expect(await page.locator('#source time').getAttribute('datetime')).toMatch(/^\d{4}-\d\d-\d\dT/)
      expect(await page.getByRole('button', { name: /Download slide render/ }).isDisabled()).toBe(true)
      expect(await page.getByRole('button', { name: /Another lantern/ }).count()).toBe(0)
      await search('lantern')
      await page.getByRole('button', { name: /lantern photo/ }).click()
      const [download] = await Promise.all([
        page.waitForEvent('download'), page.getByRole('button', { name: 'Download image' }).click()
      ])
      expect(await readFile((await download.path())!)).toEqual(host.fixture.bytes)
      const [sidecar] = await Promise.all([
        page.waitForEvent('download'), page.getByRole('link', { name: 'Save provenance' }).click()
      ])
      expect(JSON.parse(await readFile((await sidecar.path())!, 'utf8'))).toMatchObject({
        libraryId: source.libraryId, itemId: 'well:a10000000001', cachedAt: expect.any(String),
        indexGeneration: expect.any(String), sourceRevision: expect.any(String)
      })
      await search('asteroid')
      await page.getByText('No matches in the cached subset. Connect to search the full library.').waitFor()
      await context.setOffline(false)
      await page.unroute('**/api/**')
      await search('asteroid')
      await page.getByText('No matches in the available library.').waitFor()
      await search('lantern')
      await page.getByRole('button', { name: /Lantern survey 1.1/ }).click()
      expect(await page.locator('#source time').count()).toBe(0)
      expect(await page.getByRole('button', { name: /Download slide render/ }).isEnabled()).toBe(true)
      await context.close()
    } finally {
      await browser.close()
    }
  } finally {
    await host.close()
  }
}, 60_000)

test.skipIf(process.env.SLIDEWELL_FINDER_DOM !== '1')('a malformed stored row leaves other offline Words results usable', async () => {
  const host = await fixtureService()
  try {
    const browser = await chromium.launch({ headless: true })
    try {
      const page = await browser.newPage()
      await useFinderModules(page)
      await page.goto(host.base)
      const search = async () => {
        await page.getByRole('searchbox').fill('lantern')
        await page.getByRole('button', { name: 'Search', exact: true }).click()
      }
      await search()
      const good = page.getByRole('button', { name: /Lantern survey 1.1/ })
      await good.waitFor()
      await page.evaluate(async () => {
        const { offlineTransaction, result } = await window.importFinderAsset('/finder-offline-db.js')
        await offlineTransaction(['previews'], 'readwrite', async (previews) => {
          const [valid] = await result(previews.index('library').getAll('fixture-library'))
          await result(previews.add({ ...valid, key: 'malformed-fixture', preview: undefined,
            item: { ...valid.item, itemId: 'malformed-fixture', title: 123 } }))
          await result(previews.add({ ...valid, key: 'undated-fixture', cachedAt: NaN, preview: undefined,
            item: { ...valid.item, itemId: 'undated-fixture', title: 'Undated lantern' } }))
        })
      })
      await page.route('**/api/**', (route) => route.abort('internetdisconnected'))
      await search()
      await good.locator('time').waitFor({ timeout: 3000 })
      expect(await good.locator('time').getAttribute('datetime')).toMatch(/^\d{4}-\d\d-\d\dT/)
      expect(await page.locator('#status').textContent()).toContain('from the cached subset')
      expect(await page.getByRole('button', { name: /123/ }).count()).toBe(0)
      expect(await page.getByRole('button', { name: /Undated lantern/ }).count()).toBe(0)
    } finally {
      await browser.close()
    }
  } finally {
    await host.close()
  }
}, 60_000)

test.skipIf(process.env.SLIDEWELL_FINDER_DOM !== '1').each(['missing', 'throwing'])(
  'live Words works with %s IndexedDB', async (availability) => {
    const host = await fixtureService()
    try {
      const browser = await chromium.launch({ headless: true })
      try {
        const page = await browser.newPage()
        await page.addInitScript((mode) => {
          if (mode === 'missing') Object.defineProperty(window, 'indexedDB', { value: undefined })
          else Object.defineProperty(indexedDB, 'open', { value() { throw new Error('Fixture storage denied') } })
        }, availability)
        await page.goto(host.base)
        await page.getByRole('searchbox').fill('lantern')
        await page.getByRole('button', { name: 'Search', exact: true }).click()
        await page.getByRole('button', { name: /Lantern survey 1.1/ }).waitFor({ timeout: 3000 })
        expect(await page.locator('#results time').count()).toBe(0)
      } finally {
        await browser.close()
      }
    } finally {
      await host.close()
    }
  }, 60_000
)

test.skipIf(process.env.SLIDEWELL_FINDER_DOM !== '1')('a second library can search live and only an explicit click forgets the previous library', async () => {
  const first = await fixtureService()
  try {
    const second = await fixtureService(async ({ scope }) => {
      scope.libraryId = 'second-library'
      const db = new DatabaseSync(join(scope.wellRoot, 'well.db'))
      try {
        db.prepare('UPDATE well_fts SET slug = ? WHERE id = ?').run('second-library-lantern', 'a10000000001')
      } finally {
        db.close()
      }
    })
    try {
      const browser = await chromium.launch({ headless: true })
      try {
        const page = await browser.newPage()
        await useFinderModules(page)
        await page.goto(first.base)
        await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
        const search = async (query = 'lantern') => {
          await page.getByRole('searchbox').fill(query)
          await page.getByRole('button', { name: 'Search', exact: true }).click()
        }
        const originalSlide = page.getByRole('button', { name: /Lantern survey 1.1/ })
        const originalImage = page.getByRole('button', { name: /^lantern photo\b/ })
        const secondImage = page.getByRole('button', { name: /second library lantern/ })
        await search()
        await originalSlide.waitFor()
        await page.waitForFunction(() => Array.from(document.querySelectorAll<HTMLImageElement>('#results img'))
          .every((image) => image.naturalWidth > 0))
        const original = await page.evaluate(async () => {
          const { previewCatalogue } = await window.importFinderAsset('/finder-preview-catalogue.js')
          const { pinPack, writePack } = await window.importFinderAsset('/finder-pinned-packs.js')
          const { queuePack } = await window.importFinderAsset('/finder-pack-requests.js')
          const { offlineTransaction } = await window.importFinderAsset('/finder-offline-db.js')
          const library = await (await fetch('/api/library')).json()
          const { items } = await (await fetch('/api/search?mode=words&q=lantern')).json()
          const image = items.find((item) => item.corpusId === 'well')
          const budget = 1024 * 1024
          const pack = await pinPack({ libraryId: library.libraryId, item: image, operationId: 'pinned', budget })
          await queuePack({ libraryId: library.libraryId, item: image, operationId: 'pending', budget })
          const secondLibrary = { ...library, libraryId: 'second-library' }
          const secondItem = { ...pack.item, libraryId: secondLibrary.libraryId, title: 'Earlier second library lantern' }
          await previewCatalogue().remember(secondLibrary, [secondItem])
          await offlineTransaction(['packs', 'settings'], 'readwrite', (packs, settings) =>
            writePack(packs, settings, 'pinned', secondItem, pack, budget))
          await queuePack({ libraryId: secondLibrary.libraryId, item: { ...secondItem, itemId: 'well:unmatched' },
            operationId: 'pending', budget })
          return pack.item
        })
        const alternateResults = await (await second.request('/api/search?mode=words&q=lantern')).json()
        const shared = alternateResults.items.find((item: { itemId: string }) => item.itemId === original.itemId)
        expect(shared).toMatchObject({ libraryId: 'second-library', title: 'second library lantern' })
        expect(shared.sourceRevision).not.toBe(original.sourceRevision)
        const kept = await snapshotFinderStorage(page)
        expect(kept.settings.expectedLibrary).toBe('fixture-library')
        expect(kept.previews).toEqual(expect.arrayContaining([
          expect.objectContaining({ key: JSON.stringify(['fixture-library', 'well', original.itemId]), item: original,
            preview: expect.objectContaining({ type: 'image/webp', sha256: expect.any(String) }) }),
          expect.objectContaining({ key: JSON.stringify(['second-library', 'well', original.itemId]),
            item: { ...original, libraryId: 'second-library', title: 'Earlier second library lantern' } })
        ]))
        for (const id of ['fixture-library', 'second-library']) {
          expect(kept.packs).toContainEqual(expect.objectContaining({ key: JSON.stringify([id, 'pinned']),
            item: expect.objectContaining({ libraryId: id, itemId: original.itemId }),
            rendition: expect.objectContaining({ type: 'image/png', sha256: expect.any(String) }) }))
          expect(kept.operations).toContainEqual(expect.objectContaining({ key: JSON.stringify([id, 'pending']),
            item: expect.objectContaining({ libraryId: id }), state: 'waiting' }))
        }
        const counts = (libraryId: string) => page.evaluate(async (id) => {
          const { offlineTransaction, result } = await window.importFinderAsset('/finder-offline-db.js')
          return offlineTransaction(['previews', 'packs', 'operations'], 'readonly', (...stores) =>
            Promise.all(stores.map((store) => result(store.index('library').count(id)))))
        }, libraryId)
        const fromSecond = async (route: Route) => {
          const url = new URL(route.request().url())
          const response = await second.request(url.pathname + url.search)
          await route.fulfill({ status: response.status, contentType: response.headers.get('content-type')!,
            body: Buffer.from(await response.arrayBuffer()) })
        }
        await page.route('**/api/**', fromSecond)
        await page.reload()
        await page.waitForFunction(() => document.querySelector('#connection')?.textContent !== 'Connecting to the library…')
        expect(await page.locator('#connection').textContent()).toBe('This is a different library from the one kept on this computer.')
        await search()
        await secondImage.click()
        await page.waitForFunction(() => document.querySelector<HTMLImageElement>('#preview')!.naturalWidth > 0)
        expect(await page.locator('#source').textContent()).toContain('second-library')
        expect(await page.locator('#results time').count()).toBe(0)
        expect(await originalImage.count()).toBe(0)
        expect(await snapshotFinderStorage(page), 'live second-library results must leave kept storage untouched')
          .toEqual(kept)

        await page.unroute('**/api/**', fromSecond)
        await page.route('**/api/**', (route) => route.abort('internetdisconnected'))
        await page.context().setOffline(true)
        await page.reload()
        await page.waitForFunction(() => document.querySelector<HTMLOptionElement>('option[value=meaning]')?.disabled)
        await search()
        await originalImage.click()
        expect(await page.locator('#source').textContent()).toContain('fixture-library')
        await page.locator('#source time').waitFor()
        expect(await secondImage.count()).toBe(0)
        expect(await page.getByRole('button', { name: /Earlier second library lantern/ }).count()).toBe(0)
        await page.waitForFunction(() => document.querySelector<HTMLImageElement>('#preview')!.naturalWidth > 0)
        const [download] = await Promise.all([
          page.waitForEvent('download'), page.getByRole('button', { name: 'Download image' }).click()
        ])
        expect(await readFile((await download.path())!)).toEqual(first.fixture.bytes)
        expect(await snapshotFinderStorage(page)).toEqual(kept)

        await page.context().setOffline(false)
        await page.unroute('**/api/**')
        await page.reload()
        // Return to the first library without matching the queued image and resuming its transfer.
        await search('"lantern survey"')
        await originalSlide.click()
        expect(await page.locator('#source').textContent()).toContain('fixture-library')
        expect(await page.locator('#results time').count()).toBe(0)
        expect(await originalImage.count()).toBe(0)
        const reconnected = await snapshotFinderStorage(page)
        expect(reconnected.settings.expectedLibrary).toBe(kept.settings.expectedLibrary)
        expect(reconnected.packs).toEqual(kept.packs)
        expect(reconnected.operations).toEqual(kept.operations)

        await page.route('**/api/**', fromSecond)
        await page.reload()
        await search()
        await secondImage.waitFor()
        const forget = page.getByRole('button', { name: 'Forget the kept copy' })
        const [retried] = await Promise.all([
          page.waitForResponse((response) => response.url().includes('/api/search?')), forget.click()
        ])
        expect(retried.ok()).toBe(true)
        await secondImage.waitFor()
        expect(await forget.count()).toBe(0)
        expect(await counts('fixture-library')).toEqual([0, 0, 0])
        expect(await counts('second-library')).toEqual([expect.any(Number), 1, 1])
        expect(await page.evaluate(async () => {
          const { lastLibrary } = await window.importFinderAsset('/finder-local-words.js')
          return lastLibrary()
        })).toBe('second-library')
      } finally {
        await browser.close()
      }
    } finally {
      await second.close()
    }
  } finally {
    await first.close()
  }
}, 60_000)
