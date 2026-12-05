// Run after a source build: node e2e/triage-scan-outcomes.mjs
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { finish } from './support/result.mjs'
import { createScratch, launchHidden } from './support/scratch.mjs'

const work = createScratch('scan')
console.log('Fixture and profile:', work)
const userData = join(work, 'userData')
const archive = join(work, 'archive')
const source = join(work, 'source')
const chosen = join(work, 'chosen')
for (const path of [userData, archive, source, chosen]) mkdirSync(path)
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
writeFileSync(join(source, 'fixture-start.png'), png)
writeFileSync(join(chosen, 'Beacon.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'))
writeFileSync(join(chosen, 'Unrelated.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==', 'base64'))
writeFileSync(join(userData, 'config.json'), JSON.stringify({
  archiveRoot: archive, wellRoot: join(work, 'well'), othersArchiveRoot: join(work, 'others'),
  vaultRoot: join(work, 'vault'), screenshotRoot: source
}))

const app = await launchHidden(userData, join(work, 'home'), { isolatePreferences: true })
const failures = []
try {
  const win = await app.firstWindow({ timeout: 20_000 })
  win.setDefaultTimeout(10_000)
  const main = await app.browserWindow(win)
  assert.equal(await main.evaluate((window) => window.isVisible()), false)
  await win.locator('.view-switch .scope-tab', { hasText: 'Triage' }).click()
  await win.getByText('fixture-start.png', { exact: true }).waitFor()

  const errors = []
  win.on('pageerror', (error) => errors.push(error.message))
  await app.evaluate(({ BrowserWindow, dialog, ipcMain }, folder) => {
    const { webContents } = BrowserWindow.getAllWindows()[0]
    const { ipc } = webContents
    const channel = 'triage:scan'
    const scan = ipcMain._invokeHandlers.get(channel)
    if (!scan) throw new Error('Triage scan handler not registered')
    const state = globalThis.scanTest = { calls: 0, gate: null, choices: 0, folder, muteUpdates: false }
    const send = webContents.send.bind(webContents)
    webContents.send = (name, ...args) => {
      // The retry must refresh from its own reply even without scan notifications.
      if (state.muteUpdates && (name === 'triage:progress' || name === 'triage:changed')) return
      send(name, ...args)
    }
    dialog.showOpenDialog = async () => {
      state.choices++
      return state.folder ? { canceled: false, filePaths: [state.folder] } : { canceled: true, filePaths: [] }
    }
    ipc.handle(channel, async (event) => {
      state.calls++
      const gate = state.gate
      state.gate = null
      if (!gate) return scan(event)
      gate.arrive()
      const outcome = await gate.reply
      if (outcome === 'reject') throw new Error('Fixture scan rejected')
      return { ok: false, indexed: 0, total: 0, offline: 0 }
    })
  }, chosen)

  const panel = win.locator('.triage-panel')
  const scan = panel.getByTitle('Re-scan the source for new files')
  const choose = panel.getByRole('button', { name: /Change folder/ })
  const progress = panel.locator('.triage-progress')
  const snapshot = async () => ({ busy: await scan.isDisabled(), result: (await progress.allTextContents()).join('') })
  const callCounts = () => app.evaluate(() => ({ scans: globalThis.scanTest.calls, choices: globalThis.scanTest.choices }))
  const flush = () => win.evaluate(async () => {
    // Let the preceding IPC reply and its React updates reach the DOM.
    await window.sw.archive.available()
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  const check = (name, actual, expected) => {
    console.log(JSON.stringify({ name, actual, expected }))
    try {
      assert.deepEqual(actual, expected)
    } catch {
      failures.push(name)
    }
  }
  const failure = async (name, button, outcome) => {
    const calls = await app.evaluate(() => {
      const state = globalThis.scanTest
      const { promise: reply, resolve: release } = Promise.withResolvers()
      const { promise: arrived, resolve: arrive } = Promise.withResolvers()
      state.gate = { reply, arrive }
      state.release = release
      state.arrived = arrived
      return state.calls
    })
    await button.click()
    await app.evaluate(() => {
      const signal = AbortSignal.timeout(5000)
      return Promise.race([
        globalThis.scanTest.arrived,
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('No scan reached the fixture gate'))))
      ])
    })
    await panel.getByRole('button', { name: /scanning/i }).waitFor()
    assert.equal(await app.evaluate(() => globalThis.scanTest.calls), calls + 1)
    console.log(JSON.stringify({ name, pending: await snapshot() }))
    if (outcome === 'reject') {
      const views = win.getByRole('tablist', { name: 'View' })
      await views.getByRole('tab', { name: 'Search', exact: true }).click()
      await panel.waitFor({ state: 'detached' })
      await views.getByRole('tab', { name: 'Triage', exact: true }).click()
      await panel.locator('.triage-root').waitFor()
      check('Returning to Triage preserves the pending scan', await snapshot(), { busy: true, result: 'scanning…' })
    }
    const pendingCalls = await callCounts()
    const bothDisabled = (await scan.isDisabled()) && (await choose.isDisabled())
    await scan.evaluate((button) => button.click())
    await choose.evaluate((button) => button.click())
    await flush()
    check(`${name} blocks both controls while scanning`, { bothDisabled, calls: await callCounts() }, {
      bothDisabled: true, calls: pendingCalls
    })
    await app.evaluate((_electron, value) => globalThis.scanTest.release(value), outcome)
    await flush()
    check(name, { ...await snapshot(), errors: errors.splice(0) }, { busy: false, result: 'scan failed', errors: [] })
  }

  await scan.click()
  await progress.filter({ hasText: '0 new · 1 media files' }).waitFor()
  check('A zero-new scan reports the real total', await snapshot(), { busy: false, result: '0 new · 1 media files' })

  const beforeCancel = await callCounts()
  await app.evaluate(() => { globalThis.scanTest.folder = null })
  await choose.click()
  await flush()
  check('A cancelled chooser starts no scan', { ...await snapshot(), choiceEnabled: await choose.isEnabled(), calls: await callCounts() }, {
    busy: false, result: '0 new · 1 media files', choiceEnabled: true,
    calls: { scans: beforeCancel.scans, choices: beforeCancel.choices + 1 }
  })
  await app.evaluate((_electron, folder) => { globalThis.scanTest.folder = folder }, chosen)

  await failure('Folder choice reports a declared scan failure', choose, 'decline')
  assert.equal(await panel.locator('.triage-root').getAttribute('title'), chosen)
  await failure('Rescan recovers from a rejected reply', scan, 'reject')

  assert.equal(await scan.isEnabled(), true, 'Rescan is unavailable for retry')
  const search = panel.getByRole('textbox')
  await search.fill('Beacon')
  await panel.getByText('No undecided items.', { exact: true }).waitFor()
  await app.evaluate(() => { globalThis.scanTest.muteUpdates = true })
  const beforeRetry = await callCounts()
  await scan.click()
  await progress.filter({ hasText: '2 new · 2 media files' }).waitFor()
  await panel.getByText('Beacon.png', { exact: true }).waitFor()
  check('A successful retry refreshes rows under the active Triage query', {
    ...await snapshot(), query: await search.inputValue(), rows: await panel.locator('.triage-name').allTextContents(),
    calls: await callCounts()
  }, {
    busy: false, result: '2 new · 2 media files', query: 'Beacon', rows: ['Beacon.png'],
    calls: { scans: beforeRetry.scans + 1, choices: beforeRetry.choices }
  })
} catch (error) {
  console.error(error)
  failures.push(error.message)
} finally {
  await app.close()
}
finish(failures.join('; '))
