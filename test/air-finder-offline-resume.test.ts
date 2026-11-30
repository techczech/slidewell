import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { chromium } from 'playwright'
import { expect, test } from 'vitest'
import { fixtureService } from './support/finder-service'
import { useFinderModules } from './support/finder-offline-browser'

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
