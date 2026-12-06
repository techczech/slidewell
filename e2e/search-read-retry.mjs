// Mount the production Search renderer with the browser bridge and invented archive replies.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { finish, recordFailure } from './support/result.mjs'

const query = 'signal map'
const refusal = 'test-only archive refusal at /fixture/private-path'
const routes = ['searchMatched', 'listDecks', 'deckSlides']

function installFixture({ query, refusal, routes }) {
  const deck = {
    id: 'paper-compass', title: 'Paper Compass', filename: 'paper-compass.pptx', date: null,
    category: 'Cartography', ownership: 'mine', slideCount: 2, coverThumbUrl: null
  }
  function slide(title, slideOrder) {
    return {
      kind: 'slide', title, text: title, snippet: '', rank: 1, deck: deck.id, deckTitle: deck.title,
      filename: deck.filename, category: deck.category, date: null, slideOrder, usedInDecks: 1,
      reference: `[use: ppt:${deck.id}#${slideOrder}]`, thumbUrl: null
    }
  }
  const replies = {
    searchMatched: (text, _filters, mode, titles = text === query ? ['Signal map', 'Map legend'] : []) => ({
      requested: mode, mode, modelReady: true, pictureError: null, ms: { words: 0, meaning: null },
      words: titles.map((title, index) => {
        const item = slide(title, index + 1)
        return { representative: item, members: [item], size: 1, deckCount: 1 }
      }),
      related: []
    }),
    listDecks: () => [deck],
    deckSlides: () => [slide('Compass cover', 1), slide('Compass notes', 2)]
  }
  const calls = []
  const pending = new Map()
  const unhandled = []
  const unexpectedArchiveCalls = []
  let holdNext = null
  window.addEventListener('unhandledrejection', (event) => unhandled.push(String(event.reason)))
  window.searchFixture = {
    calls, unhandled, unexpectedArchiveCalls,
    hold(route) {
      if (holdNext) throw new Error(`Already waiting for ${holdNext.route}`)
      const id = calls.length
      holdNext = { route, id }
      return id
    },
    settle(id, refuse, titles) {
      const reply = pending.get(id)
      if (!reply) throw new Error(`Read ${id} did not reach the bridge`)
      pending.delete(id)
      if (refuse) reply.reject(new Error(refusal))
      else reply.resolve(reply.result(titles))
    }
  }

  // main.tsx installs the ordinary browser mock. Override only the reads under test
  // and record unexpected archive commands, without exposing an Electron bridge.
  let sw
  Object.defineProperty(window, 'sw', {
    get: () => sw,
    set(mock) {
      for (const route of routes) {
        mock.archive[route] = async (...args) => {
          calls.push({ route, args })
          const result = (titles) => route === 'searchMatched' ? replies.searchMatched(...args, titles) : replies[route]()
          if (holdNext?.route !== route) return result()
          const { id } = holdNext
          holdNext = null
          return new Promise((resolve, reject) => pending.set(id, { resolve, reject, result }))
        }
      }
      const archiveReads = new Set([...routes, 'available', 'categories', 'decks', 'deckDetail', 'fromCounts',
        'moreLikeThis', 'onTalkUsageChanged', 'slideImages', 'slideStructure'])
      mock.archive = new Proxy(mock.archive, {
        get(target, key) {
          if (archiveReads.has(key) || typeof target[key] !== 'function') return target[key]
          return (...args) => {
            unexpectedArchiveCalls.push(key)
            return target[key](...args)
          }
        }
      })
      const pictureStatus = mock.picture.status
      mock.picture.status = async () => ({ ...await pictureStatus(), model: 'ready' })
      sw = mock
    }
  })
}

const fixture = (page, action, arg) => page.evaluate(action, arg)
const searchBox = (page) => page.locator('.search-input')
const owner = (page) => page.getByRole('combobox', { name: 'Owner', exact: true })
const tab = (page, name) => page.getByRole('tab', { name, exact: true })
const results = (page) => page.locator('main.results')
const loading = (page) => results(page).getByText('loading…', { exact: true })
const retry = (page) => results(page).getByRole('button', { name: 'Retry', exact: true })

async function openSearch(browser, url) {
  const page = await browser.newPage()
  await page.addInitScript(installFixture, { query, refusal, routes })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(url)
  try {
    await page.getByRole('tablist', { name: 'Match', exact: true }).getByText('Words', { exact: true }).click()
  } catch (error) {
    throw new Error(`${error.message}\nPage errors: ${errors.join(' | ')}\n${await page.locator('body').ariaSnapshot()}`)
  }
  await owner(page).selectOption('all')
  await searchBox(page).fill(query)
  await results(page).getByText('Signal map', { exact: true }).waitFor()
  return page
}

async function seeInContext(page) {
  await results(page).getByText('Signal map', { exact: true }).click({ button: 'right' })
  await page.getByRole('button', { name: 'See in context (whole presentation)' }).click()
}

const cases = [
  { name: 'Slides', route: 'searchMatched', activate: (page) => tab(page, 'Both').click() },
  { name: 'Presentations', route: 'listDecks', activate: (page) => tab(page, 'Presentations').click() },
  { name: 'See in context', route: 'deckSlides', activate: seeInContext }
]

async function hold(page, route) {
  return fixture(page, (name) => window.searchFixture.hold(name), route)
}

async function settle(page, id, refuse, titles) {
  await fixture(page, (args) => window.searchFixture.settle(...args), [id, refuse, titles])
}

async function refuseRead(page, { name, route, activate }) {
  const id = await hold(page, route)
  await activate(page)
  await loading(page).waitFor()
  const call = await fixture(page, (name) => window.searchFixture.calls.findLast((call) => call.route === name), route)
  assert.equal(await searchBox(page).inputValue(), query)
  assert.equal(await owner(page).inputValue(), 'all')
  if (route === 'searchMatched') {
    assert.equal(call.args[0], query)
    assert.equal(call.args[1].owner, 'all')
    assert.equal(call.args[2], 'both')
  } else if (route === 'listDecks') {
    assert.equal(call.args[0].type, 'decks')
    assert.equal(call.args[0].owner, 'all')
  } else {
    assert.deepEqual(call.args, ['paper-compass'])
  }
  await settle(page, id, true)
  // Main emits an unhandled refusal and stays loading. A repaired renderer commits
  // its alert instead. Wait for either observable event before checking the DOM.
  await page.waitForFunction((marker) =>
    document.querySelector('main.results [role="alert"]') ||
    window.searchFixture.unhandled.some((message) => message.includes(marker)), refusal)
  const state = await results(page).innerText()
  assert.equal(await loading(page).count(), 0, `${name} stayed loading after the read refused. Results: ${JSON.stringify(state)}`)
  assert.equal(await retry(page).count(), 1, `${name} should offer Retry`)
  assert.ok(!state.includes(refusal), `${name} exposed the raw refusal`)
}

const server = await createServer({
  configFile: false, root: resolve(import.meta.dirname, '../src/renderer'), plugins: [react()],
  logLevel: 'error', server: { host: '127.0.0.1', port: 0 }
})
let browser
try {
  await server.listen()
  const url = server.resolvedUrls.local[0]
  browser = await chromium.launch({ headless: true })
  for (const scenario of cases) {
    const page = await openSearch(browser, url)
    try {
      await refuseRead(page, scenario)
      console.log(`PASS ${scenario.name} settles a refused read and offers Retry`)
    } catch (error) {
      console.error(`FAIL ${scenario.name}: ${error.message}`)
      recordFailure(`${scenario.name}: ${error.message}`)
    } finally {
      await page.close()
    }
  }

  const page = await openSearch(browser, url)
  await searchBox(page).fill('missing constellation')
  await results(page).getByText('No matches for “missing constellation”.', { exact: true }).waitFor()
  assert.equal(await loading(page).count(), 0)
  assert.equal(await retry(page).count(), 0)
  assert.equal(await results(page).getByRole('alert').count(), 0)
  console.log('PASS a clean empty reply shows the ordinary empty result')
} finally {
  await browser?.close()
  await server.close()
}
finish()
