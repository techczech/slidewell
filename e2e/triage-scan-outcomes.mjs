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
    const { ipc } = BrowserWindow.getAllWindows()[0].webContents
    const channel = 'triage:scan'
    const scan = ipcMain._invokeHandlers.get(channel)
    if (!scan) throw new Error('Triage scan handler not registered')
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
    const state = globalThis.scanTest = { calls: 0, gate: null }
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
  const snapshot = async () => ({ busy: await scan.isDisabled(), result: await progress.textContent() })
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
    await app.evaluate((_electron, value) => globalThis.scanTest.release(value), outcome)
    await flush()
    check(name, { ...await snapshot(), errors: errors.splice(0) }, { busy: false, result: 'scan failed', errors: [] })
  }

  await failure('Folder choice reports a declared scan failure', choose, 'decline')
  assert.equal(await panel.locator('.triage-root').getAttribute('title'), chosen)
  await failure('Rescan recovers from a rejected reply', scan, 'reject')
} catch (error) {
  console.error(error)
  failures.push(error.message)
} finally {
  await app.close()
}
finish(failures.join('; '))
