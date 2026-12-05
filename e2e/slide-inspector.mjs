// Run after a source build: node e2e/slide-inspector.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { finish } from './support/result.mjs'
import { createScratch, launchHidden } from './support/scratch.mjs'

const a = { deck: 'smoke-deck-1', order: 2, title: 'Calendars', asset: 'assets/calendars.webp' }
const b = { deck: 'smoke-deck-2', order: 2, title: 'Orchids', asset: 'assets/orchids.webp' }
const c = { deck: a.deck, order: 3, title: 'Lanterns', asset: 'assets/lanterns.webp' }
const scratch = createScratch('sd')
console.log('Fixture and profile:', scratch)
const archiveRoot = execFileSync(process.execPath, [
  fileURLToPath(new URL('./support/make-smoke-archive.mjs', import.meta.url)), scratch
], { encoding: 'utf8' }).trim()

// Give the selected slides distinct asset URLs, independent of their render thumbnails.
for (const slide of [a, b, c]) {
  const extracted = join(archiveRoot, 'extracted', slide.deck)
  const file = join(extracted, 'presentation.json')
  const doc = JSON.parse(readFileSync(file, 'utf8'))
  const node = doc.sections[0].slides.find(({ order }) => order === slide.order)
  node.content.find(({ type }) => type === 'image').src = slide.asset
  copyFileSync(join(extracted, 'assets/sample.webp'), join(extracted, slide.asset))
  writeFileSync(file, JSON.stringify(doc))
  slide.json = JSON.stringify(node, null, 2)
}

const userData = join(scratch, 'userData')
mkdirSync(userData)
writeFileSync(join(userData, 'config.json'), JSON.stringify({
  archiveRoot, wellRoot: join(scratch, 'well'), othersArchiveRoot: join(scratch, 'others'),
  vaultRoot: join(scratch, 'no-vault')
}))

const app = await launchHidden(userData, join(scratch, 'home'), { isolatePreferences: true })
const failures = []
try {
  const win = await app.firstWindow({ timeout: 20000 })
  win.setDefaultTimeout(10000)
  await win.waitForLoadState('domcontentloaded')
  const pageErrors = []
  win.on('pageerror', (error) => pageErrors.push(error.message))
  await app.evaluate(({ BrowserWindow, ipcMain }, similar) => {
    const { ipc } = BrowserWindow.getAllWindows()[0].webContents
    const gates = []
    globalThis.slideTestGates = gates
    // Hold delivery only. Use the production preload and read the generated archive
    // through the real handlers for both requests.
    for (const channel of ['archive:slide-structure', 'archive:slide-images']) {
      const readDetail = ipcMain._invokeHandlers.get(channel)
      if (!readDetail) throw new Error(`Handler missing: ${channel}`)
      ipc.handle(channel, async (event, deck, order) => {
        const gate = gates.find((g) => !g.claimed && g.channel === channel && g.deck === deck && g.order === order)
        if (gate) gate.claimed = true
        const reply = await readDetail(event, deck, order)
        if (gate) {
          gate.arrive(reply)
          const outcome = await gate.held
          if (outcome === 'missing') return channel === 'archive:slide-structure' ? null : []
          if (outcome === 'error') throw new Error('Fixture slide detail read failed')
        }
        return reply
      })
    }
    // Only the ranking is synthetic. The selected suggestion and both its detail
    // replies come through the real archive handlers.
    const readPictureStatus = ipcMain._invokeHandlers.get('picture:status')
    const readDeckSlides = ipcMain._invokeHandlers.get('archive:deck-slides')
    ipc.handle('picture:status', async (event) => ({ ...await readPictureStatus(event), model: 'ready' }))
    ipc.handle('archive:more-like-this', async (event) => {
      const items = await readDeckSlides(event, similar.deck)
      return { state: 'ok', items: items.filter((item) => item.slideOrder === similar.order) }
    })
  }, b)

  const sidebar = win.locator('.deck-sidebar')
  const title = sidebar.locator('.deck-sidebar-head b')
  const json = sidebar.locator('.inspector-json')
  const assets = sidebar.locator('.inspector-asset:not(.wide)')
  const card = (slide) => win.locator('main .card').filter({
    has: win.getByText(slide.title, { exact: true })
  })
  const channels = { json: 'archive:slide-structure', assets: 'archive:slide-images' }

  const hold = (key, kind, { deck, order }) => app.evaluate((_electron, params) => {
    const { promise: arrived, resolve: arrive } = Promise.withResolvers()
    const { promise: held, resolve: release } = Promise.withResolvers()
    globalThis.slideTestGates.push({ ...params, arrived, arrive, held, release })
  }, { key, channel: channels[kind], deck, order })
  const waitForHeld = (key) => app.evaluate((_electron, id) => {
    const gate = globalThis.slideTestGates.find((g) => g.key === id)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No reply reached gate ${id}`)), 10000)
      gate.arrived.then((reply) => {
        clearTimeout(timer)
        resolve(reply)
      })
    })
  }, key)
  const release = async (key, outcome) => {
    await app.evaluate((_electron, { key, outcome }) => {
      globalThis.slideTestGates.find((g) => g.key === key).release(outcome)
    }, { key, outcome })
    await win.evaluate(async () => {
      // An IPC round trip followed by paint lets the released reply reach the UI.
      await window.sw.archive.available()
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
  }
  const assetUrls = () => assets.evaluateAll((imgs) => imgs.map((img) => img.getAttribute('src')))
  const assetUrl = (slide) => `swarchive://f/${Buffer.from(join(archiveRoot, 'extracted', slide.deck, slide.asset)).toString('base64url')}`
  const waitForDetails = (slide) => win.waitForFunction(({ expectedTitle, expectedJson, expectedAsset }) =>
    document.querySelector('.deck-sidebar-head b')?.textContent === expectedTitle &&
    document.querySelector('.inspector-json')?.textContent === expectedJson &&
    document.querySelector('.inspector-asset:not(.wide)')?.getAttribute('src') === expectedAsset,
  { expectedTitle: slide.title, expectedJson: slide.json, expectedAsset: assetUrl(slide) })
  const check = (name, actual, expected) => {
    try {
      assert.deepEqual(actual, expected)
      console.log(`PASS  ${name}`)
    } catch (error) {
      console.log(`FAIL  ${name}\n${error.message}`)
      failures.push(name)
    }
  }

  await hold('a-json', 'json', a)
  await hold('a-assets', 'assets', a)
  await card(a).click()
  await win.keyboard.press('i')
  await sidebar.waitFor()
  assert.equal(await title.textContent(), a.title)
  assert.equal(await waitForHeld('a-json'), a.json)
  assert.deepEqual(await waitForHeld('a-assets'), [{ thumbUrl: assetUrl(a) }])

  await card(b).click()
  await waitForDetails(b)
  await release('a-assets')
  check('Late A assets leave B asset URLs visible', await assetUrls(), [assetUrl(b)])
  await release('a-json')
  check('Late A reads leave B title visible', await title.textContent(), b.title)
  check('Late A JSON leaves B JSON visible', await json.textContent(), b.json)

  await hold('stale-json-error', 'json', a)
  await hold('stale-assets-error', 'assets', a)
  await card(a).click()
  await waitForHeld('stale-json-error')
  await waitForHeld('stale-assets-error')
  await card(b).click()
  await waitForDetails(b)
  await release('stale-assets-error', 'error')
  await release('stale-json-error', 'error')
  check('Late A errors leave B JSON visible', await json.allTextContents(), [b.json])
  check('Late A errors leave B asset URLs visible', await assetUrls(), [assetUrl(b)])

  const hasStatus = async (message) =>
    (await sidebar.getByRole('status').allTextContents()).includes(message)
  for (const outcome of ['missing', 'error']) {
    await card(a).click()
    await waitForDetails(a)
    await hold(`current-json-${outcome}`, 'json', b)
    await card(b).click()
    await waitForHeld(`current-json-${outcome}`)
    check('B JSON is loading while its read is held', await hasStatus('Loading slide JSON…'), true)
    check('A JSON is cleared while B JSON is loading', await json.count(), 0)
    await release(`current-json-${outcome}`, outcome)
    check(`B JSON ${outcome} reply settles as unavailable`, await hasStatus('Slide JSON unavailable.'), true)
    check(`B asset URLs survive B JSON ${outcome}`, await assetUrls(), [assetUrl(b)])

    await card(a).click()
    await waitForDetails(a)
    await hold(`current-assets-${outcome}`, 'assets', b)
    await card(b).click()
    await waitForHeld(`current-assets-${outcome}`)
    check('B assets are loading while their read is held', await hasStatus('Loading image assets…'), true)
    check('A asset URLs are cleared while B assets are loading', await assetUrls(), [])
    await release(`current-assets-${outcome}`, outcome)
    const message = outcome === 'error' ? 'Image assets unavailable.' : 'No image assets available.'
    check(`B asset ${outcome} reply settles with status`, await hasStatus(message), true)
    check(`B JSON survives B asset ${outcome}`, await json.textContent(), b.json)
  }
  check('Slide detail rejections are handled', pageErrors.filter((error) => error.includes('Fixture slide detail read failed')), [])

  const holdDetails = async (key, slide) => {
    await hold(`${key}-json`, 'json', slide)
    await hold(`${key}-assets`, 'assets', slide)
  }
  const waitForBoth = async (key) => {
    await waitForHeld(`${key}-json`)
    await waitForHeld(`${key}-assets`)
  }
  const releaseBoth = async (key) => {
    await release(`${key}-assets`)
    await release(`${key}-json`)
  }
  const readDetails = async () => ({
    title: await title.textContent(), json: await json.allTextContents(), urls: await assetUrls()
  })
  const expectedDetails = (slide) => ({ title: slide.title, json: [slide.json], urls: [assetUrl(slide)] })

  await holdDetails('first-a', a)
  await card(a).click()
  await waitForBoth('first-a')
  await holdDetails('same-deck-c', c)
  await card(c).click()
  await waitForBoth('same-deck-c')
  await holdDetails('latest-a', a)
  await card(a).click()
  await waitForBoth('latest-a')
  await releaseBoth('first-a')
  check('A → C → A waits for the newest A replies', await readDetails(), { title: a.title, json: [], urls: [] })
  await releaseBoth('latest-a')
  await waitForDetails(a)
  await releaseBoth('same-deck-c')
  check('Late C replies leave current A details visible in the same deck', await readDetails(), expectedDetails(a))

  await card(b).click()
  await waitForDetails(b)
  await holdDetails('before-pin', a)
  await card(a).click()
  await waitForBoth('before-pin')
  await sidebar.getByRole('button', { name: 'More like this', exact: true }).click()
  await sidebar.locator('.mlt-item').click()
  await waitForDetails(b)
  await releaseBoth('before-pin')
  check('Pinned B keeps its own details after the selected A replies arrive', await readDetails(), expectedDetails(b))
  await sidebar.getByRole('button', { name: 'back to the list', exact: true }).click()
  await waitForDetails(a)
  check('Back to the list restores A details', await readDetails(), expectedDetails(a))

  await holdDetails('before-close', b)
  await card(b).click()
  await waitForBoth('before-close')
  await sidebar.locator('.deck-sidebar-head button').click()
  await sidebar.waitFor({ state: 'hidden' })
  await holdDetails('after-reopen', b)
  await win.keyboard.press('i')
  await waitForBoth('after-reopen')
  await releaseBoth('before-close')
  check('Reopened B waits for its own replies', await readDetails(), { title: b.title, json: [], urls: [] })
  await releaseBoth('after-reopen')
  await waitForDetails(b)
  check('Reopened B displays its own replies', await readDetails(), expectedDetails(b))
} finally {
  await app.close()
}
finish(failures.length ? failures.join(', ') : null)
