import { chromium } from 'playwright'
import { expect, test } from 'vitest'
import { fixtureService } from './support/finder-service'
import { useFinderModules } from './support/finder-offline-browser'

test('the finder serves the explicit pack client as a static module', async () => {
  const host = await fixtureService()
  try {
    expect((await host.request('/finder-pinned-packs.js')).status).toBe(200)
  } finally {
    await host.close()
  }
})

test.skipIf(process.env.SLIDEWELL_FINDER_DOM !== '1')('pinning uses the checked rendition path and keeps complete packs independently of previews', async () => {
  const host = await fixtureService()
  try {
    const browser = await chromium.launch({ headless: true })
    try {
      const page = await browser.newPage()
      await useFinderModules(page)
      await page.goto(host.base)
      const saved = await page.evaluate(async () => {
        const packsAsset = '/finder-pinned-packs.js'
        const previewsAsset = '/finder-preview-catalogue.js'
        const { pinPack, readPack } = await window.importFinderAsset(packsAsset)
        const { previewCatalogue } = await window.importFinderAsset(previewsAsset)
        const library = await (await fetch('/api/library')).json()
        const { items } = await (await fetch('/api/search?mode=words&q=lantern')).json()
        const item = items.find((entry) => entry.corpusId === 'well')
        if (!item) throw new Error('Fixture has no well image')
        const options = { libraryId: library.libraryId, item, budget: 1024 * 1024 }
        async function attempt(operationId, request?, budget = options.budget) {
          try {
            await pinPack({ ...options, operationId, budget, request })
            return 'unexpected success'
          } catch (error) {
            return { name: error.name, message: error.message }
          }
        }
        const mismatch = await attempt('mismatch', async (path, signal) => {
          const response = await fetch(path, { signal })
          const headers = new Headers(response.headers)
          headers.set('X-SlideWell-SHA256', '0'.repeat(64))
          return new Response(response.body, { headers })
        })
        const interrupted = await attempt('interrupted', async (path, signal) => {
          const response = await fetch(path, { signal })
          const reader = response.body!.getReader()
          let sent = false
          return new Response(new ReadableStream({
            async pull(controller) {
              if (sent) return controller.error(new Error('Fixture transfer interrupted'))
              const { value } = await reader.read()
              sent = true
              controller.enqueue(value!.slice(0, 12))
              await reader.cancel()
            }
          }), { headers: response.headers })
        })
        const tiny = await attempt('tiny', undefined, 1)
        const missing = await Promise.all(['mismatch', 'interrupted', 'tiny'].map((id) => readPack(library.libraryId, id)))
        await pinPack({ ...options, operationId: 'chosen' })
        await previewCatalogue().remember(library, items)
        await previewCatalogue({ budget: 0 }).remember(library, [])
        return { mismatch, interrupted, tiny, missing, previews: (await previewCatalogue().list(library.libraryId)).length }
      })
      expect(saved).toEqual({
        mismatch: { name: 'Error', message: 'The download did not match its expected hash. Try again.' },
        interrupted: { name: 'TypeError', message: expect.any(String) },
        tiny: { name: 'Error', message: 'The pin budget would be exceeded.' },
        missing: [undefined, undefined, undefined], previews: 0
      })
      await page.reload()
      const pack = await page.evaluate(async () => {
        const packsAsset = '/finder-pinned-packs.js'
        const { readPack } = await window.importFinderAsset(packsAsset)
        const { item, rendition, sha256, cachedAt } = await readPack('fixture-library', 'chosen')
        return { item, bytes: [...new Uint8Array(await rendition.arrayBuffer())], sha256, cachedAt,
          other: await readPack('another-library', 'chosen') }
      })
      expect(Buffer.from(pack.bytes)).toEqual(host.fixture.bytes)
      expect(pack.item).toMatchObject({
        libraryId: 'fixture-library', itemId: 'well:a10000000001', source: expect.any(String),
        indexGeneration: expect.any(String), sourceRevision: expect.any(String)
      })
      expect(pack.sha256).toMatch(/^[a-f0-9]{64}$/)
      expect(pack.cachedAt).toBeGreaterThan(0)
      expect(pack.other).toBeUndefined()
    } finally {
      await browser.close()
    }
  } finally {
    await host.close()
  }
}, 60_000)
