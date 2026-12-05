// Run after a source build: node e2e/deck-inspector.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { finish } from './support/result.mjs'
import { createScratch, launchHidden } from './support/scratch.mjs'

const a = { id: 'smoke-deck-1', title: 'The Paper Observatory' }
const b = { id: 'smoke-deck-2', title: 'The Imaginary Botanic Garden' }
const work = createScratch('deck', { keep: true })
console.log('Fixture and profile:', work)
const archiveRoot = execFileSync(process.execPath, [
  fileURLToPath(new URL('./support/make-smoke-archive.mjs', import.meta.url)), work
], { encoding: 'utf8' }).trim()
const userData = join(work, 'userData')
mkdirSync(userData)
writeFileSync(join(userData, 'config.json'), JSON.stringify({
  archiveRoot, wellRoot: join(work, 'well'), othersArchiveRoot: join(work, 'others')
}))

const app = await launchHidden(userData, join(work, 'home'), { isolatePreferences: true })
const failures = []
try {
  const win = await app.firstWindow({ timeout: 20000 })
  win.setDefaultTimeout(10000)
  await win.waitForLoadState('domcontentloaded')
  await app.evaluate(({ BrowserWindow, ipcMain }) => {
    const { ipc } = BrowserWindow.getAllWindows()[0].webContents
    const channel = 'archive:deck-detail'
    // Keep the production preload and handler. Intercept delivery of the real IPC result
    // for just this window, with one-shot gates armed by the test.
    const readDetail = ipcMain._invokeHandlers.get(channel)
    if (!readDetail) throw new Error('Deck detail handler not registered')
    const gates = new Map()
    const reveals = []
    globalThis.deckTest = { gates, reveals }
    ipc.handle(channel, async (event, pid) => {
      const gate = [...gates.values()].find((entry) => entry.pid === pid && !entry.claimed)
      if (gate) gate.claimed = true
      const detail = await readDetail(event, pid)
      if (gate) {
        gate.arrive(detail?.title ?? null)
        const result = await gate.held
        if (result === 'missing') return null
        if (result === 'error') throw new Error('Fixture detail read failed')
      }
      return detail
    })
    ipc.handle('shell:reveal', (_event, url) => {
      reveals.push(url)
      return true
    })
  })

  const sidebar = win.locator('.deck-sidebar')
  const title = sidebar.locator('.deck-sidebar-head b')
  const seeAll = sidebar.getByRole('button', { name: 'See all slides' })
  const reveal = sidebar.getByRole('button', { name: 'Reveal in Finder' })
  const card = (deck) => win.locator('main .deck-card').filter({ hasText: deck.title })
  const openPresentations = async () => {
    await win.getByRole('tab', { name: 'Presentations', exact: true }).click()
    await card(a).waitFor()
    await card(b).waitFor()
  }
  const waitForDetail = (deck) => win.waitForFunction(
    (expected) => document.querySelector('.deck-sidebar-head b')?.textContent === expected &&
      document.querySelector('.deck-sidebar .details-table') !== null, deck.title
  )
  const hold = async (key, deck) => {
    await app.evaluate((_electron, { key, pid }) => {
      const { promise: arrived, resolve: arrive } = Promise.withResolvers()
      const { promise: held, resolve: release } = Promise.withResolvers()
      globalThis.deckTest.gates.set(key, { pid, arrived, arrive, held, release })
    }, { key, pid: deck.id })
  }
  const waitForHeldDetail = async (key, deck) => {
    const reply = await app.evaluate((_electron, key) => {
      const gate = globalThis.deckTest.gates.get(key)
      const timer = setTimeout(() => gate.arrive('No detail request reached the gate'), 10000)
      return gate.arrived.finally(() => clearTimeout(timer))
    }, key)
    assert.equal(reply, deck.title, `Held detail (${key}) contains the real fixture metadata`)
  }
  const flush = () => win.evaluate(async () => {
    // Another IPC round-trip followed by paint lets the renderer process the released reply.
    await window.sw.archive.available()
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  const release = async (key, result) => {
    await app.evaluate((_electron, { key, result }) => {
      globalThis.deckTest.gates.get(key).release(result)
    }, { key, result })
    await flush()
  }
  const check = (name, actual, expected) => {
    console.log(JSON.stringify({ name, actual, expected }))
    try {
      assert.deepEqual(actual, expected)
    } catch {
      failures.push(name)
    }
  }
  const sidebarTitle = () => title.count().then((count) => count ? title.textContent() : null)
  const enabled = async (button) => (await button.count()) > 0 && await button.isEnabled()
  const close = sidebar.locator('.deck-sidebar-head button')
  const checkInactive = async (name, deck, status) => {
    check(name, {
      title: await sidebarTitle(),
      status: (await sidebar.getByRole('status').allTextContents()).join(''),
      seeAll: await enabled(seeAll),
      reveal: await enabled(reveal)
    }, { title: deck.title, status, seeAll: false, reveal: false })
  }
  const pending = 'Loading presentation details…'
  const unavailable = 'Presentation details unavailable.'
  const revealPaths = async () => {
    const urls = await app.evaluate(() => globalThis.deckTest.reveals)
    return urls.map((url) => url && Buffer.from(new URL(url).pathname.slice(1), 'base64url')
      .toString().split('/').slice(-3).join('/'))
  }

  await openPresentations()
  await hold('late-a', a)
  await card(a).click()
  await waitForHeldDetail('late-a', a)
  await card(b).click()
  await waitForDetail(b)
  await release('late-a')
  check('Late A leaves the sidebar on selected B', await sidebarTitle(), b.title)
  await seeAll.click()
  const context = win.locator('.context-banner b')
  await context.waitFor()
  check('See all slides opens selected B after late A', await context.textContent(), b.title)
  check('Only B slides are shown', await win.locator('main .card-title').allTextContents(),
    ['Ferns', 'Orchids', 'Seeds', 'Mosses', 'Bark', 'Ponds'])

  await openPresentations()
  await card(a).click()
  await waitForDetail(a)
  await hold('pending-b', b)
  await card(b).click()
  await waitForHeldDetail('pending-b', b)
  const offerSeeAll = await enabled(seeAll)
  const offerReveal = await enabled(reveal)
  if (offerReveal) {
    await reveal.click()
    await flush()
  }
  check('While B is pending, actions are disabled', { offerSeeAll, offerReveal },
    { offerSeeAll: false, offerReveal: false })
  check('While B is pending, Reveal targets no file', await revealPaths(), [])
  await release('pending-b')
  await waitForDetail(b)
  const earlierReveals = (await revealPaths()).length
  await reveal.click()
  await flush()
  check('When B is ready, Reveal targets B', (await revealPaths()).slice(earlierReveals),
    ['smoke-deck-2/renders/slide_0001.webp'])

  // A missing or rejected reply must clear the previous deck's actions.
  for (const result of ['missing', 'error']) {
    await card(a).click()
    await waitForDetail(a)
    await hold(result, b)
    await card(b).click()
    await waitForHeldDetail(result, b)
    await release(result, result)
    await checkInactive(`B is unavailable after detail returns ${result === 'missing' ? 'null' : 'an error'}`, b, unavailable)
    await close.click()
    await card(b).click()
    await waitForDetail(b)
    check(`B recovers on reopen after a ${result} reply`, await enabled(seeAll), true)
  }

  // Returning to A before the first A reply arrives must wait for the new A reply.
  await hold('first-a', a)
  await card(a).click()
  await waitForHeldDetail('first-a', a)
  await hold('rapid-b', b)
  await card(b).click()
  await waitForHeldDetail('rapid-b', b)
  await hold('latest-a', a)
  await card(a).click()
  await waitForHeldDetail('latest-a', a)
  await release('first-a')
  await checkInactive('A → B → A ignores the first A reply', a, pending)
  await release('latest-a')
  await waitForDetail(a)
  await release('rapid-b')
  check('Late B leaves the latest A detail ready', { title: await sidebarTitle(), ready: await enabled(seeAll) },
    { title: a.title, ready: true })

  for (const exit of ['close', 'leave Presentations']) {
    await hold(exit, b)
    await card(b).click()
    await waitForHeldDetail(exit, b)
    if (exit === 'close') {
      await close.click()
    } else {
      await win.getByRole('tablist', { name: 'Content type' }).getByText('Slides', { exact: true }).click()
    }
    await sidebar.waitFor({ state: 'hidden' })
    if (exit !== 'close') await openPresentations()
    await hold('reopen', b)
    await card(b).click()
    await waitForHeldDetail('reopen', b)
    await release(exit)
    await checkInactive(`Reopening after ${exit} ignores the closed request`, b, pending)
    await release('reopen')
    await waitForDetail(b)
    // Each iteration starts from A ready, so clicking B starts a fresh request.
    await card(a).click()
    await waitForDetail(a)
  }
} finally {
  await app.close()
}
finish(failures.length ? failures.join(', ') : null)
