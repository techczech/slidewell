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
        await gate.held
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
    const reply = await app.evaluate((_electron, key) => globalThis.deckTest.gates.get(key).arrived, key)
    assert.equal(reply, deck.title, 'The held reply contains the real fixture metadata')
  }
  const flush = () => win.evaluate(async () => {
    // Another IPC round-trip followed by paint lets the renderer process the released reply.
    await window.sw.archive.available()
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  const release = async (key) => {
    await app.evaluate((_electron, key) => globalThis.deckTest.gates.get(key).release(), key)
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
  const revealCalls = await app.evaluate(() => globalThis.deckTest.reveals)
  check('While B is pending, actions are disabled', { offerSeeAll, offerReveal },
    { offerSeeAll: false, offerReveal: false })
  check('While B is pending, Reveal targets no file', revealCalls.map((url) =>
    Buffer.from(new URL(url).pathname.slice(1), 'base64url').toString().split('/').slice(-3).join('/')), [])
  await release('pending-b')
  await waitForDetail(b)
} finally {
  await app.close()
}
finish(failures.length ? failures.join(', ') : null)
