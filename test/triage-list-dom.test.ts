import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { chromium, type Browser } from 'playwright'
import { createServer, type ViteDevServer } from 'vite'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { TriageItem } from '../src/preload'

type List = Window['sw']['triage']['list']
type Reply = Awaited<ReturnType<List>>
type Request = { args: Parameters<List>; resolve: (reply: Reply) => void }

declare global {
  interface Window {
    triageFixture: { requests: Request[]; scanProgress: (line: string) => void }
  }
}

// Like the Review browser test, use the real renderer with an in-memory preload.
test.runIf(process.env.SLIDEWELL_TRIAGE_DOM === '1')('a late scan list cannot replace rows for the selected source app', async () => {
  const page = await browser.newPage()
  try {
    await page.goto(server.resolvedUrls!.local[0])
    await page.getByRole('tab', { name: 'Triage' }).waitFor()
    await page.evaluate(() => {
      const fixture: Window['triageFixture'] = { requests: [], scanProgress: () => {} }
      window.triageFixture = fixture
      window.sw.settings.captureSourceStatus = async () => [
        { path: '/fixture/captures', exists: true, primary: true, namedOnly: false }
      ]
      window.sw.triage.list = (...args) => new Promise((resolve) => fixture.requests.push({ args, resolve }))
      window.sw.triage.onProgress = (receive) => {
        fixture.scanProgress = receive
        return () => { fixture.scanProgress = () => {} }
      }
    })
    await page.getByRole('tab', { name: 'Triage' }).click()
    const waitForRequest = async (index: number) => {
      await page.waitForFunction((i) => window.triageFixture.requests.length > i, index)
      return page.evaluate((i) => window.triageFixture.requests[i].args, index)
    }
    const reply = (index: number, result: Reply) => page.evaluate(async ({ index, result }) => {
      window.triageFixture.requests[index].resolve(result)
      // Let the promise continuation and the React commit run before reading the grid.
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
    }, { index, result })
    const rows = page.locator('.triage-name')

    expect(await waitForRequest(0)).toEqual(['', 'undecided', 'scanned', 150, 0, undefined])
    await reply(0, answer('Initial.png', 'Mossgrid'))
    await rows.filter({ hasText: 'Initial.png' }).waitFor()
    await page.evaluate(() => window.triageFixture.scanProgress('Scanning fixture'))
    expect(await waitForRequest(1)).toEqual(['', 'undecided', 'scanned', 150, 0, undefined])

    await page.getByRole('button', { name: /^App / }).click()
    await page.getByRole('checkbox', { name: /Brightloom/ }).check()
    await page.getByRole('button', { name: 'Done' }).click()
    expect(await waitForRequest(2)).toEqual(['', 'undecided', 'scanned', 150, 0, ['Brightloom']])
    await reply(2, answer('Filtered.png', 'Brightloom'))
    await rows.filter({ hasText: 'Filtered.png' }).waitFor()

    await reply(1, answer('Unfiltered scan.png', 'Mossgrid', true))
    expect(await rows.allTextContents()).toEqual(['Filtered.png'])
    expect(await page.getByRole('button', { name: /Next/ }).count()).toBe(0)
  } finally {
    await page.close()
  }
})

let server: ViteDevServer
let browser: Browser
beforeAll(async () => {
  if (process.env.SLIDEWELL_TRIAGE_DOM !== '1') return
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
