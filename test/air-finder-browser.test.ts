import sharp from 'sharp'
import { readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { chromium, type Route } from 'playwright'
import { expect, test, describe } from 'vitest'
import { fixtureService } from './support/finder-service'
import { useFinderModules, snapshotFinderStorage } from './support/finder-offline-browser'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

describe('air-finder-dom', () => {
test.skipIf(process.env.SLIDEWELL_FINDER_DOM !== '1')('Air finder browser journey through the real HTTP service', async () => {
  const host = await fixtureService()
  try {
    const browser = await chromium.launch({ headless: true })
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, acceptDownloads: true })
      const errors: string[] = []
      page.on('pageerror', (err) => errors.push(err.message))
      await page.goto(host.base)
      expect(await page.locator('.workspace').evaluate((el) => getComputedStyle(el).display)).toBe('grid')
      const search = async (q: string) => {
        await page.getByRole('searchbox').fill(q)
        await page.getByRole('button', { name: 'Search', exact: true }).click()
      }
      await search('lantern')
      await page.getByRole('button', { name: /Lantern survey 1.1/ }).click()
      await page.getByRole('heading', { name: 'Lantern survey 1.1' }).waitFor()
      await page.waitForFunction(() => (document.querySelector('#preview') as HTMLImageElement).naturalWidth > 0)
      await page.getByRole('button', { name: 'More like this' }).click()
      await page.getByRole('region', { name: 'Similar results' }).getByRole('button', { name: /Lantern survey 2.1/ }).waitFor()
      await page.getByLabel('Match').selectOption('meaning')
      await search('glowing beacons')
      await page.getByRole('button', { name: /lantern photo.*Meaning/ }).click()
      const downloadButton = page.getByRole('button', { name: 'Download image' })
      const provenanceLink = page.locator('#provenance')
      const offeredDownloads: string[] = []
      page.on('download', (download) => offeredDownloads.push(download.suggestedFilename()))
      await page.route('**/api/download/*', async (route) => {
        const response = await route.fetch()
        await route.fulfill({ response, headers: { ...response.headers(), 'x-slidewell-sha256': '0'.repeat(64) } })
      }, { times: 1 })
      await downloadButton.click()
      await page.getByText('The download did not match its expected hash. Try again.').waitFor()
      await provenanceLink.waitFor({ state: 'hidden' })
      expect(await provenanceLink.getAttribute('href')).toBeNull()
      expect(offeredDownloads).toEqual([])

      const [image] = await Promise.all([
        page.waitForEvent('download'), downloadButton.click()
      ])
      const imageBytes = await readFile((await image.path())!)
      expect(imageBytes).toEqual(host.fixture.bytes)
      const [sidecar] = await Promise.all([
        page.waitForEvent('download'), page.getByRole('link', { name: 'Save provenance' }).click()
      ])
      expect(JSON.parse(await readFile((await sidecar.path())!, 'utf8'))).toMatchObject({
        libraryId: 'fixture-library', itemId: 'well:a10000000001',
        sha256: createHash('sha256').update(imageBytes).digest('hex')
      })
      await page.setViewportSize({ width: 390, height: 700 })
      const layout = await page.evaluate(() => ({
        width: document.documentElement.scrollWidth,
        overflow: [...document.querySelectorAll('body *')].filter((el) => el.getBoundingClientRect().right > innerWidth + 1)
          .slice(0, 10).map((el) => el.id || el.getAttribute('class') || el.tagName)
      }))
      expect(layout).toEqual({ width: 390, overflow: [] })
      host.setModelReady(false)
      await search('lantern')
      await page.getByRole('button', { name: /Lantern survey 1.1/ }).click()
      expect(await page.getByLabel('Match').isVisible()).toBe(false)
      expect(await page.getByRole('button', { name: 'More like this' }).isVisible()).toBe(false)
      expect(await page.getByRole('region', { name: 'Similar results' }).isVisible()).toBe(false)
      expect(await page.getByRole('searchbox').getAttribute('placeholder')).toBe('Words you remember')
      host.setModelReady(true)
      await search('lantern')
      await page.getByRole('button', { name: /Lantern survey 1.1/ }).click()
      expect(await page.getByLabel('Match').isVisible()).toBe(true)
      expect(await page.getByRole('button', { name: 'More like this' }).isVisible()).toBe(true)
      await search('asteroid')
      await page.getByText('No matches in the available library.').waitFor()
      await page.context().setOffline(true)
      // Capture the status before IndexedDB can replace it with cached results.
      const searchStatuses = await page.evaluateHandle(() => {
        const status = document.querySelector('#status')!
        const messages: string[] = []
        new MutationObserver(() => messages.push(status.textContent!)).observe(status, { childList: true })
        return messages
      })
      await search('lantern')
      await page.getByText(/shown from the cached subset/).waitFor()
      const offline = 'The host is offline or the connection was lost.'
      expect(await searchStatuses.jsonValue()).not.toContainEqual(expect.stringContaining(offline))
      await page.getByText(offline).waitFor()
      expect(errors).toEqual([])
    } finally {
      await browser.close()
    }
  } finally {
    await host.close()
  }
}, 60_000)
})

describe('air-finder-offline-packs', () => {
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
})

describe('air-finder-offline-previews', () => {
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

test.skipIf(process.env.SLIDEWELL_FINDER_DOM !== '1')('a kept preview follows the selected slide revision across catalogue writes', async () => {
  const host = await fixtureService()
  try {
    const browser = await chromium.launch({ headless: true })
    try {
      const page = await browser.newPage()
      await useFinderModules(page)
      await page.goto(host.base)
      const snapshot = (fetchPreview = false) => page.evaluate(async (initial) => {
        const { previewCatalogue } = await window.importFinderAsset('/finder-preview-catalogue.js')
        const { localWords } = await window.importFinderAsset('/finder-local-words.js')
        const cache = previewCatalogue()
        const library = await (await fetch('/api/library')).json()
        const { items } = await (await fetch('/api/search?mode=words&q=lantern')).json()
        const item = items.find((entry) => entry.itemId === 'slide:fixture-deck-1#1')
        await cache.remember(library, [item])
        if (initial) await cache.preview(item)
        const [row] = await localWords(library.libraryId, '"lantern survey 1 1"')
        return { revision: item.sourceRevision, generation: item.indexGeneration, previewBytes: row.preview?.size ?? 0 }
      }, fetchPreview)
      const revise = (hash: string) => {
        const db = new DatabaseSync(join(host.fixture.scope.archiveRoot, 'registry', 'slides.db'))
        try {
          db.exec('BEGIN')
          const next = hash + '-changed'
          db.prepare('UPDATE slides SET content_hash = ? WHERE content_hash = ?').run(next, hash)
          db.prepare('UPDATE slide_locations SET content_hash = ? WHERE content_hash = ?').run(next, hash)
          db.exec('COMMIT')
        } finally {
          db.close()
        }
      }
      const first = await snapshot(true)
      expect(first.previewBytes).toBeGreaterThan(0)
      revise('fixture-deck-2-1')
      const other = await snapshot()
      expect(other.generation).not.toBe(first.generation)
      expect(other.revision).toBe(first.revision)
      expect(other.previewBytes).toBe(first.previewBytes)
      revise('fixture-deck-1-1')
      const changed = await snapshot()
      expect(changed.revision).not.toBe(first.revision)
      expect(changed.previewBytes).toBe(0)
    } finally {
      await browser.close()
    }
  } finally {
    await host.close()
  }
}, 60_000)
})

describe('air-finder-offline-resume', () => {
test('the finder serves the explicit request and resume client', async () => {
  const host = await fixtureService()
  try {
    expect((await host.request('/finder-pack-requests.js')).status).toBe(200)
  } finally {
    await host.close()
  }
})

test.skipIf(process.env.SLIDEWELL_FINDER_DOM !== '1')('only explicit requests survive restart and a changed source never resumes', async () => {
  const host = await fixtureService()
  try {
    const browser = await chromium.launch({ headless: true })
    try {
      const context = await browser.newContext()
      await useFinderModules(context)
      let page = await context.newPage()
      await page.goto(host.base)
      const partial = await page.evaluate(async () => {
        const queueAsset = '/finder-pack-requests.js'
        const packAsset = '/finder-pinned-packs.js'
        const { queuePack, resumePack, cancelPack, readPackRequest } = await window.importFinderAsset(queueAsset)
        const { readPack } = await window.importFinderAsset(packAsset)
        const library = await (await fetch('/api/library')).json()
        const { items } = await (await fetch('/api/search?mode=words&q=lantern')).json()
        const stable = items.find((entry) => entry.title === 'Lantern survey 1.1')
        const changed = items.find((entry) => entry.corpusId === 'well')
        if (!stable || !changed) throw new Error('Fixtures missing')
        const chosen = { survive: stable, changed, cancelled: stable }
        for (const [operationId, item] of Object.entries(chosen)) {
          await queuePack({ libraryId: library.libraryId, item, operationId, budget: 4 * 1024 * 1024 })
        }
        await cancelPack(library.libraryId, 'cancelled')
        const requests = ['survive', 'changed'].map(async (operationId) => {
          const item = chosen[operationId]
          await resumePack(library.libraryId, operationId, {
            reauthorise: async () => ({ library, item }),
            request: async (path, signal) => {
              const response = await fetch(path, { signal })
              const reader = response.body!.getReader()
              let sent = false
              return new Response(new ReadableStream({
                async pull(controller) {
                  if (sent) return controller.error(new TypeError('Fixture transfer restarted after disconnect'))
                  const { value } = await reader.read()
                  sent = true
                  controller.enqueue(value!.slice(0, 12))
                  await reader.cancel()
                }
              }), { headers: response.headers })
            }
          })
          const request = await readPackRequest(library.libraryId, operationId)
          return { state: request.state, partial: request.partial?.size, published: !!await readPack(library.libraryId, operationId) }
        })
        const expected = await (await fetch('/api/download/' + stable.ref)).arrayBuffer()
        return { requests: await Promise.all(requests), stable, changed, expected: [...new Uint8Array(expected)] }
      })
      expect(partial.requests).toEqual([
        { state: 'transferring', partial: 12, published: false },
        { state: 'transferring', partial: 12, published: false }
      ])
      host.expire()
      const replacement = await sharp({ create: { width: 100, height: 50, channels: 3, background: '#28358a' } }).png().toBuffer()
      await writeFile(join(host.fixture.scope.wellRoot, 'images', 'lantern-photo.png'), replacement)
      await page.close()
      page = await context.newPage()
      const downloads: string[] = []
      page.on('request', (request) => {
        if (new URL(request.url()).pathname.startsWith('/api/download/')) downloads.push(request.url())
      })
      await page.goto(host.base)
      const search = async () => {
        await page.getByRole('searchbox').fill('lantern')
        await page.getByRole('button', { name: 'Search', exact: true }).click()
        await page.getByRole('button', { name: /Lantern survey 1.1/ }).waitFor()
      }
      await search()
      await page.waitForFunction(async () => {
        const asset = '/finder-pack-requests.js'
        const { readPackRequest } = await window.importFinderAsset(asset)
        return (await readPackRequest('fixture-library', 'survive')).state === 'complete' &&
          (await readPackRequest('fixture-library', 'changed')).state === 'conflict'
      })
      await search()
      const after = await page.evaluate(async () => {
        const queueAsset = '/finder-pack-requests.js'
        const packAsset = '/finder-pinned-packs.js'
        const { readPackRequest, resumeMatchingPacks } = await window.importFinderAsset(queueAsset)
        const { readPack } = await window.importFinderAsset(packAsset)
        const library = await (await fetch('/api/library')).json()
        const { items } = await (await fetch('/api/search?mode=words&q=lantern')).json()
        await resumeMatchingPacks(library, items)
        const pack = await readPack(library.libraryId, 'survive')
        return {
          item: pack.item, bytes: [...new Uint8Array(await pack.rendition.arrayBuffer())],
          changed: await readPack(library.libraryId, 'changed'),
          cancelled: await readPackRequest(library.libraryId, 'cancelled'),
          surviving: await readPackRequest(library.libraryId, 'survive')
        }
      })
      expect(downloads).toHaveLength(1)
      expect(downloads[0]).not.toContain(partial.stable.ref)
      expect(after.bytes).toEqual(partial.expected)
      expect(after.item).toMatchObject({
        itemId: partial.stable.itemId, libraryId: partial.stable.libraryId, sourceRevision: partial.stable.sourceRevision
      })
      expect(after.changed).toBeUndefined()
      expect(after.cancelled).toMatchObject({ state: 'failed', reason: 'cancelled' })
      expect(after.surviving.state).toBe('complete')
      expect(after.surviving.partial).toBeUndefined()
      await context.close()
    } finally {
      await browser.close()
    }
  } finally {
    await host.close()
  }
}, 60_000)
})

describe('air-finder-offline-words', () => {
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
  'Words searches live and reports disconnection once with %s IndexedDB', async (availability) => {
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
        await page.context().setOffline(true)
        await page.getByRole('button', { name: 'Search', exact: true }).click()
        await page.getByText('The host is offline or the connection was lost.').waitFor()
        await page.getByText('Connect to search the full library.', { exact: true }).waitFor()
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
})
