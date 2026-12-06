// Run after npm run build. The real renderer, preload, settings store and SQLite index use only fixture paths.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { acquireLock } from '@app-patterns/settings/node'
import { createScratch, launchHidden } from './support/scratch.mjs'

const work = realpathSync(createScratch('pick'))
const userData = join(work, 'userData')
const previous = join(work, 'previous')
const others = join(work, 'others')
const well = join(work, 'well')
const vault = join(work, 'vault')
const fixtureArchive = () => execFileSync(process.execPath, ['e2e/support/make-smoke-archive.mjs', work], { encoding: 'utf8' }).trim()
const refusedBind = fixtureArchive()
const successful = fixtureArchive()
mkdirSync(userData)
mkdirSync(previous)
mkdirSync(vault)
mkdirSync(join(others, 'registry'), { recursive: true })
writeFileSync(join(userData, 'config.json'), JSON.stringify({
  archiveRoot: previous, othersArchiveRoot: others, wellRoot: well, vaultRoot: vault
}))

const launch = () => launchHidden(userData, join(work, 'home'), { isolatePreferences: true })
const settingsPath = join(userData, 'settings.json')
const persistedPath = () => JSON.parse(readFileSync(settingsPath, 'utf8')).settings['library.archiveRoot']
const select = (app, path) => app.evaluate(({ dialog }, picked) => {
  let selectionDelivered
  const delivered = new Promise((resolve) => { selectionDelivered = resolve })
  dialog.showOpenDialog = Object.assign(async () => {
    // Let the awaiting picker handle the dialog result before the test observes the pending save.
    setImmediate(selectionDelivered)
    return { canceled: picked === null, filePaths: picked === null ? [] : [picked] }
  }, { delivered })
}, path)
const chosenPath = (win) => win.evaluate(async () => (await window.sw.settings.getPaths()).archiveRoot)
async function pathOnScreen(win, path) {
  await win.waitForFunction((expected) => document.querySelector('.statusbar .path')?.textContent === expected, path, { timeout: 5000 })
}
const chooseButton = (win) => win.getByRole('button', { name: 'choose folder', exact: true })

let app
let db
try {
  app = await launch()
  let win = await app.firstWindow()
  await pathOnScreen(win, previous)
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => !w.isVisible())), true)

  // Bind the previous archive in the real store, then make its registry unavailable to show the picker.
  const previousRegistry = join(previous, 'registry')
  mkdirSync(previousRegistry)
  assert.equal((await win.evaluate(() => window.sw.picture.estimate())).slides, 0)
  rmdirSync(previousRegistry)
  db = new DatabaseSync(join(well, 'picture-search.db'))
  const boundPath = () => db.prepare("SELECT value FROM meta WHERE key = 'slide_archive_root'").get().value
  assert.equal(boundPath(), previous)

  await select(app, null)
  assert.equal(await win.evaluate(() => window.sw.settings.chooseArchive()), null, 'Cancel acknowledges no folder')
  assert.equal(persistedPath(), previous)
  await pathOnScreen(win, previous)
  console.log('PASS Cancel retains the saved and displayed archive')

  // Choosing the Others library is refused by the existing settings overlap rule.
  await select(app, others)
  const lock = await acquireLock(settingsPath)
  const request = win.evaluate(() => window.sw.settings.chooseArchive())
  let reply
  try {
    await app.evaluate(({ dialog }) => dialog.showOpenDialog.delivered)
    const pathDuringSave = await chosenPath(win)
    await win.evaluate(() => window.sw.picture.estimate())
    assert.equal(boundPath(), previous, 'an index read during the save keeps the previous root')
    assert.equal(pathDuringSave, previous, 'readers see the previous choice while the save is pending')
  } finally {
    await lock.release()
    reply = await request
  }
  assert.equal(reply, null, 'a refused save acknowledges no folder')
  assert.equal(await chosenPath(win), previous)
  assert.equal(persistedPath(), previous)
  await pathOnScreen(win, previous)
  assert.equal(boundPath(), previous)
  console.log('PASS refused settings save retains the previous choice and index root')

  db.exec(`CREATE TRIGGER refuse_picker_bind BEFORE UPDATE ON meta WHEN NEW.key = 'slide_archive_root'
    BEGIN SELECT RAISE(ROLLBACK, 'fixture refuses the picture-index bind'); END`)
  await select(app, refusedBind)
  await Promise.race([
    chooseButton(win).click().then(() => pathOnScreen(win, refusedBind)),
    new Promise((_, reject) => win.once('pageerror', reject))
  ])
  assert.equal(await chosenPath(win), refusedBind)
  assert.equal(persistedPath(), refusedBind)
  assert.equal(boundPath(), previous)
  const failedIndex = await win.evaluate(async () => (await window.sw.picture.status()).index)
  assert.equal(failedIndex.phase, 'error')
  assert.equal(failedIndex.error, 'fixture refuses the picture-index bind')
  console.log('PASS refused bind reports the SQLite cause and displays the saved choice')

  await app.close()
  app = await launch()
  win = await app.firstWindow()
  await pathOnScreen(win, refusedBind)
  assert.equal(await chosenPath(win), refusedBind)
  assert.equal(boundPath(), previous)
  db.exec('DROP TRIGGER refuse_picker_bind')
  assert.ok((await win.evaluate(() => window.sw.picture.estimate())).slides > 0)
  assert.equal(boundPath(), refusedBind)
  console.log('PASS the saved path reopens and the next picture estimate binds it')

  // Make the current registry unavailable again, so the real footer can open the picker.
  renameSync(join(refusedBind, 'registry'), join(refusedBind, 'parked-registry'))
  await win.reload()
  await pathOnScreen(win, refusedBind)
  await select(app, successful)
  await chooseButton(win).click()
  await pathOnScreen(win, successful)
  await win.getByText('● archive connected', { exact: true }).waitFor({ timeout: 5000 })
  await win.locator('.card').first().waitFor({ timeout: 5000 })
  assert.equal(await chosenPath(win), successful)
  assert.equal(persistedPath(), successful)
  assert.equal(boundPath(), successful)
  assert.notEqual((await win.evaluate(() => window.sw.picture.status())).index.phase, 'error')
  console.log('PASS successful save and bind refresh the connected archive and its results')
} finally {
  await app?.close()
  db?.close()
}
