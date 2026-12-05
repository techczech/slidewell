import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { chromium, type Browser, type Page } from 'playwright'
import { createServer, type ViteDevServer } from 'vite'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import type { TriageItem } from '../src/preload'

type List = Window['sw']['triage']['list']
type Reply = Awaited<ReturnType<List>>
type Request = { args: Parameters<List>; resolve: (reply: Reply) => void }
type ScanResult = Awaited<ReturnType<Window['sw']['triage']['scan']>>

declare global {
  interface Window {
    triageFixture: {
      requests: Request[]
      scanProgress: (line: string) => void
      finishScan?: (result: ScanResult) => void
    }
  }
}

// Like the Review browser test, use the real renderer with an in-memory preload.
describe.runIf(process.env.SLIDEWELL_TRIAGE_DOM === '1')('Triage list replies', () => {
  let server: ViteDevServer
  let browser: Browser
  let page: Page

  beforeAll(async () => {
    server = await createServer({
      configFile: false, root: fileURLToPath(new URL('../src/renderer', import.meta.url)),
      plugins: [react()], logLevel: 'error',
      server: { host: '127.0.0.1', port: 0 }
    })
    await server.listen()
    browser = await chromium.launch({ headless: true })
  })

  afterAll(async () => {
    await browser?.close()
    await server?.close()
  })

  beforeEach(async () => {
    page = await browser.newPage()
    await page.goto(server.resolvedUrls!.local[0])
    await page.getByRole('tab', { name: 'Triage' }).waitFor()
    await page.evaluate(() => {
      const fixture: Window['triageFixture'] = { requests: [], scanProgress: () => {} }
      window.triageFixture = fixture
      window.sw.settings.captureSourceStatus = async () => [
        { path: '/fixture/captures', exists: true, primary: true, namedOnly: false }
      ]
      window.sw.triage.list = (...args) => new Promise((resolve) => fixture.requests.push({ args, resolve }))
      window.sw.triage.scan = () => new Promise((resolve) => { fixture.finishScan = resolve })
      window.sw.triage.onProgress = (receive) => {
        fixture.scanProgress = receive
        return () => { fixture.scanProgress = () => {} }
      }
    })
    await page.getByRole('tab', { name: 'Triage' }).click()
  })

  afterEach(async () => {
    await page?.close()
  })

  const waitForRequest = async (index: number) => {
    await page.waitForFunction((i) => window.triageFixture.requests.length > i, index)
    return page.evaluate((i) => window.triageFixture.requests[i].args, index)
  }
  const reply = (index: number, result: Reply) => page.evaluate(async ({ index, result }) => {
    window.triageFixture.requests[index].resolve(result)
    // Let the promise continuation and the React commit run before reading the grid.
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
  }, { index, result })
  const rows = () => page.locator('.triage-name')
  const next = () => page.getByRole('button', { name: /Next/ })

  test('a late scan list cannot replace rows for the selected source app', async () => {
    expect(await waitForRequest(0)).toEqual(['', 'undecided', 'scanned', 150, 0, undefined])
    await reply(0, answer('Initial.png', 'Mossgrid'))
    await rows().filter({ hasText: 'Initial.png' }).waitFor()
    await page.evaluate(() => window.triageFixture.scanProgress('Scanning fixture'))
    expect(await waitForRequest(1)).toEqual(['', 'undecided', 'scanned', 150, 0, undefined])

    await page.getByRole('button', { name: /^App / }).click()
    await page.getByRole('checkbox', { name: /Brightloom/ }).check()
    await page.getByRole('button', { name: 'Done' }).click()
    expect(await waitForRequest(2)).toEqual(['', 'undecided', 'scanned', 150, 0, ['Brightloom']])
    await reply(2, answer('Filtered.png', 'Brightloom'))
    await rows().filter({ hasText: 'Filtered.png' }).waitFor()

    await reply(1, answer('Unfiltered scan.png', 'Mossgrid', true))
    expect(await rows().allTextContents()).toEqual(['Filtered.png'])
    expect(await next().count()).toBe(0)
  })

  async function requestSecondPage(): Promise<void> {
    await waitForRequest(0)
    await reply(0, answer('Page one.png', 'Mossgrid', true))
    await next().click()
    expect((await waitForRequest(1))[4]).toBe(150)
  }

  test('a late second page cannot replace the first page after going back', async () => {
    await requestSecondPage()
    await page.getByRole('button', { name: /Prev/ }).click()
    expect((await waitForRequest(2))[4]).toBe(0)
    await reply(2, answer('First page again.png', 'Mossgrid', true))
    await reply(1, answer('Second page.png', 'Mossgrid'))
    expect(await rows().allTextContents()).toEqual(['First page again.png'])
    expect(await next().isEnabled()).toBe(true)
  })

  test('a new search resets to page one while a page request is pending', async () => {
    await requestSecondPage()
    await page.getByPlaceholder(/^Search text/).fill('map')
    const firstMatch = await page.waitForFunction(() => {
      const index = window.triageFixture.requests.findIndex(({ args }) => args[0] === 'map' && args[4] === 0)
      return index === -1 ? false : index
    })
    await reply(Number(await firstMatch.jsonValue()), answer('Map.png', 'Mossgrid'))
    await reply(1, answer('Second page.png', 'Mossgrid', true))
    expect(await rows().allTextContents()).toEqual(['Map.png'])
    expect(await next().count()).toBe(0)
    const searchOffsets = await page.evaluate(() => window.triageFixture.requests
      .filter(({ args }) => args[0] === 'map').map(({ args }) => args[4]))
    expect(searchOffsets).toEqual([0])
  })

  test('a rescan started on page two refreshes page one after going back', async () => {
    await requestSecondPage()
    await reply(1, answer('Second page.png', 'Mossgrid'))
    await page.getByRole('button', { name: /Rescan/i }).click()
    await page.waitForFunction(() => Boolean(window.triageFixture.finishScan))
    await page.getByRole('button', { name: /Prev/ }).click()
    expect((await waitForRequest(2))[4]).toBe(0)
    await reply(2, answer('First page again.png', 'Mossgrid', true))

    await page.evaluate(() => window.triageFixture.finishScan?.({ ok: true, indexed: 1, total: 151, offline: 0 }))
    expect((await waitForRequest(3))[4]).toBe(0)
    await reply(3, answer('First page after scan.png', 'Mossgrid', true))
    expect(await rows().allTextContents()).toEqual(['First page after scan.png'])
  })
})

function answer(filename: string, app: string, hasMore = false): Reply {
  const item: TriageItem = {
    hash: filename, relPath: `/fixture/captures/${filename}`, filename, kind: 'image',
    ext: '.png', state: 'undecided', offline: false, mtime: 0, date: '', sizeMB: 1,
    large: false, snippet: '', thumbUrl: null, mediaUrl: null, source: '/fixture/captures',
    takenAt: null, app, windowTitle: null
  }
  const total = hasMore ? 151 : 1
  return { items: [item], counts: { undecided: total, selected: 0, included: 0, excluded: 0, total }, hasMore }
}
