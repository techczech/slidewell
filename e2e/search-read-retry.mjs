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

async function retryRead(page, scenario) {
  const alerts = {
    searchMatched: 'Could not load slides.',
    listDecks: 'Could not load presentations.',
    deckSlides: 'Could not load slides from this presentation.'
  }
  assert.equal(await results(page).getByRole('alert').innerText(), alerts[scenario.route])
  const before = await fixture(page, () => window.searchFixture.calls)
  const id = await hold(page, scenario.route)
  await retry(page).focus()
  await page.keyboard.press('Enter')
  await loading(page).waitFor()
  assert.equal(await results(page).locator('.card').count(), 0, 'pending Retry has no selectable rows')
  await settle(page, id, false)

  const titles = scenario.route === 'deckSlides' ? ['Compass cover', 'Compass notes']
    : scenario.route === 'listDecks' ? ['Paper Compass'] : ['Signal map', 'Map legend']
  await results(page).getByText(titles[0], { exact: true }).waitFor()
  assert.deepEqual(await results(page).locator('.card-title').allTextContents(), titles)
  assert.equal(await results(page).locator('.card.selected').count(), 0)
  await page.keyboard.press('ArrowRight')
  await results(page).locator('.card.selected').getByText(titles[0], { exact: true }).waitFor()
  if (titles.length > 1) {
    await page.keyboard.press('ArrowRight')
    await results(page).locator('.card.selected').getByText(titles[1], { exact: true }).waitFor()
  }

  const after = await fixture(page, () => window.searchFixture.calls)
  assert.deepEqual(after.slice(before.length), [before.findLast((call) => call.route === scenario.route)],
    'Retry issues one read of the same query, filters, match mode or presentation')
  assert.equal(await loading(page).count(), 0)
  assert.equal(await retry(page).count(), 0)
  assert.equal(await results(page).getByRole('alert').count(), 0)
  assert.equal(await searchBox(page).inputValue(), query)
  assert.equal(await owner(page).inputValue(), 'all')
  if (scenario.route === 'deckSlides') await results(page).locator('.context-banner').getByText('Paper Compass').waitFor()
  await assertBridgeQuiet(page)
}

async function assertBridgeQuiet(page) {
  const { unhandled, unexpectedArchiveCalls } = await fixture(page, () => ({
    unhandled: window.searchFixture.unhandled,
    unexpectedArchiveCalls: window.searchFixture.unexpectedArchiveCalls
  }))
  assert.deepEqual(unhandled, [], 'all refusals are handled')
  assert.deepEqual(unexpectedArchiveCalls, [], 'the journey issues no archive writes or commands')
}

async function afterPaint(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
}

async function lateSuccess(browser, url) {
  const page = await openSearch(browser, url)
  try {
    const older = await hold(page, 'searchMatched')
    await tab(page, 'Both').click()
    await loading(page).waitFor()
    const newer = await hold(page, 'searchMatched')
    await owner(page).selectOption('others')
    await settle(page, older, false, ['Superseded slide'])
    await afterPaint(page)
    assert.equal(await loading(page).count(), 1, 'an older success cannot settle the newer filter read')
    assert.equal(await results(page).locator('.card').count(), 0)
    await settle(page, newer, false, ['Filtered slide'])
    await results(page).getByText('Filtered slide', { exact: true }).waitFor()
    assert.equal(await owner(page).inputValue(), 'others')
    await assertBridgeQuiet(page)
    console.log('PASS changing Owner while a read is pending ignores its late success')
  } finally {
    await page.close()
  }
}

async function lateRefusal(browser, url) {
  const page = await openSearch(browser, url)
  try {
    const context = cases.find(({ route }) => route === 'deckSlides')
    await refuseRead(page, context)
    const older = await hold(page, 'deckSlides')
    await retry(page).click()
    await loading(page).waitFor()
    await results(page).getByRole('button', { name: /exit context/ }).press('Enter')
    await results(page).getByText('Signal map', { exact: true }).waitFor()
    await settle(page, older, true)
    await afterPaint(page)
    assert.equal(await results(page).getByRole('alert').count(), 0)
    assert.equal(await results(page).locator('.context-banner').count(), 0)
    assert.deepEqual(await results(page).locator('.card-title').allTextContents(), ['Signal map', 'Map legend'])
    await assertBridgeQuiet(page)
    console.log('PASS exiting context while Retry is pending ignores its late refusal')
  } finally {
    await page.close()
  }
}

async function navigateAway(browser, url) {
  const page = await openSearch(browser, url)
  try {
    await refuseRead(page, cases[0])
    const older = await hold(page, 'searchMatched')
    await retry(page).click()
    await loading(page).waitFor()
    const views = page.getByRole('tablist', { name: 'View', exact: true })
    const review = views.getByRole('tab', { name: /^Review/ })
    await review.click()
    const heading = page.locator('.rv-head h1')
    await heading.waitFor()
    const reviewHeading = await heading.innerText()

    await settle(page, older, false, ['Departed search row'])
    await afterPaint(page)
    assert.equal(await review.getAttribute('aria-selected'), 'true')
    assert.equal(await heading.innerText(), reviewHeading)
    assert.equal(await results(page).count(), 0)
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim().startsWith('Review')), true)

    const reopened = await hold(page, 'searchMatched')
    await views.getByRole('tab', { name: 'Search', exact: true }).click()
    await loading(page).waitFor()
    await settle(page, reopened, false, ['Returned search row'])
    await results(page).getByText('Returned search row', { exact: true }).waitFor()
    assert.equal(await searchBox(page).inputValue(), query)
    assert.equal(await owner(page).inputValue(), 'all')
    assert.equal(await tab(page, 'Both').getAttribute('aria-selected'), 'true')
    assert.equal(await results(page).getByRole('alert').count(), 0)
    assert.deepEqual(await results(page).locator('.card-title').allTextContents(), ['Returned search row'])
    await assertBridgeQuiet(page)
    console.log('PASS leaving Search keeps Review stable and reopening reads the preserved search')
  } finally {
    await page.close()
  }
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
      if (scenario.route === 'deckSlides') {
        // A collapsed Both band must not hide the keyboard targets of contextual slides.
        await tab(page, 'Both').click()
        await results(page).getByRole('button', { name: /Words match/ }).click()
        await page.getByRole('tablist', { name: 'Match', exact: true }).getByText('Words', { exact: true }).click()
        await results(page).getByText('Signal map', { exact: true }).waitFor()
      }
      await refuseRead(page, scenario)
      console.log(`PASS ${scenario.name} settles a refused read and offers Retry`)
      await retryRead(page, scenario)
      console.log(`PASS ${scenario.name} retries the same read and restores keyboard selection`)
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
  await page.close()

  for (const journey of [lateSuccess, lateRefusal, navigateAway]) {
    try {
      await journey(browser, url)
    } catch (error) {
      console.error(`FAIL ${journey.name}: ${error.message}`)
      recordFailure(`${journey.name}: ${error.message}`)
    }
  }
} finally {
  await browser?.close()
  await server.close()
}
finish()
