// Isolated triage e2e (ADR-0029). Runs the real scan → list → select → importSelected flow through
// the app's IPC, against throwaway dirs (temp userData + temp well + a fixture source folder), so it
// never touches the user's real well/config. Run: `node e2e/triage.mjs` (after `npm run build`).
import { finish, failedChecks } from './support/result.mjs'
import { createScratch, launchHidden } from './support/scratch.mjs'
import { mkdirSync, writeFileSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const out = (o) => console.log(JSON.stringify(o))

async function waitForTriageRows(win, expected, timeoutMs = 60_000) {
  const deadline = performance.now() + timeoutMs
  let items = []
  while (performance.now() < deadline) {
    ({ items } = await win.evaluate(() => window.sw.triage.list('', 'all', 'scanned', 50, 0)))
    if (expected.every(({ filename, source }) => items.some((row) => row.filename === filename && row.source === source))) {
      return { items }
    }
    await delay(250)
  }
  const missing = expected.filter(({ filename, source }) => !items.some((row) => row.filename === filename && row.source === source))
  return { items, error: `Timed out waiting for Triage rows: ${missing.map(({ filename }) => filename).join(', ')}` }
}

// two distinct 1x1 PNGs (different bytes → different content hashes)
const RED = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const BLUE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

const work = createScratch('triage')
const userData = join(work, 'userData')
const wellRoot = join(work, 'well')
const archiveRoot = join(work, 'archive')
const source = join(work, 'source')
const second = join(work, 'second') // a second capture source (watched)
const desk = join(work, 'desktop') // Desktop-like source: screenshot-named files only
mkdirSync(userData, { recursive: true })
const ocr = join(archiveRoot, 'tools', 'ocr')
mkdirSync(ocr, { recursive: true })
writeFileSync(join(ocr, 'vision_ocr'), "#!/bin/sh\nprintf '{}\\n'\n", { mode: 0o700 })
mkdirSync(join(source, 'sub'), { recursive: true }) // a subfolder, to prove recursive traversal
writeFileSync(join(source, 'one.png'), Buffer.from(RED, 'base64'))
writeFileSync(join(source, 'sub', 'two.png'), Buffer.from(BLUE, 'base64')) // nested
writeFileSync(join(source, 'dup.png'), Buffer.from(BLUE, 'base64')) // SAME bytes as two.png → same content hash
// distinct capture dates so date sort/group has something to order
utimesSync(join(source, 'one.png'), new Date('2024-06-01'), new Date('2024-06-01'))
utimesSync(join(source, 'sub', 'two.png'), new Date('2020-01-15'), new Date('2020-01-15'))
utimesSync(join(source, 'dup.png'), new Date('2022-03-03'), new Date('2022-03-03'))
mkdirSync(second, { recursive: true })
// a file already sitting in a source BEFORE launch: the launch scan must pick it up (no Scan press)
const PRE = 'CleanShot 2026-09-30 at 0915 from Safari with Preexisting.png'
writeFileSync(join(second, PRE), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==', 'base64'))
mkdirSync(desk, { recursive: true })
writeFileSync(join(desk, 'holiday.png'), Buffer.from(RED, 'base64')) // not a screenshot name: must be ignored
utimesSync(join(second, PRE), new Date('2010-01-01'), new Date('2010-01-01')) // oldest by mtime, so the original date ordering below is unchanged
// pre-seed the config the app reads (isolated well + the fixture as the Triage source)
writeFileSync(join(userData, 'config.json'), JSON.stringify({
  archiveRoot,
  wellRoot,
  othersArchiveRoot: join(work, 'others'),
  vaultRoot: join(work, 'vault'),
  screenshotRoot: source,
  captureSources: [{ path: second, namedOnly: false }, { path: desk, namedOnly: true }],
  pictureSearch: { paused: true, includeWell: false }
}), 'utf8')

// SLIDEWELL_E2E_HIDDEN: runs in the background — no window shown, no Dock icon, no focus taken
const app = await launchHidden(userData, join(work, 'home'), { isolatePreferences: true })
let pass = false
const result = {}
try {
  const win = await app.firstWindow({ timeout: 20000 })
  await win.waitForLoadState('domcontentloaded')
  await win.waitForTimeout(500)

  // open Triage: it is a main tab in the title bar (Search | Review | Triage)
  await win.locator('.view-switch .scope-tab', { hasText: 'Triage' }).click()
  await win.waitForSelector('.triage-panel', { timeout: 5000 })
  result.panelOpened = (await win.locator('.triage-panel').count()) === 1
  // Exercise the timer's visible-window path without showing or focusing the actual window.
  const mainWindow = await app.browserWindow(win)
  await mainWindow.evaluate((window) => {
    if (window.isVisible()) throw new Error('Triage E2E window must be hidden')
    window.isVisible = () => true
  })

  const { items: launchRows, error: launchRowsError } = await waitForTriageRows(win, [
    { filename: PRE, source: second },
    ...['one.png', 'two.png', 'dup.png'].map((filename) => ({ filename, source }))
  ])
  const pre = launchRows.filter((x) => x.filename === PRE)
  if (launchRowsError) result.launchRowsError = launchRowsError
  result.launchScanPicksUp = !launchRowsError && pre.length === 1 && pre[0].app === 'Safari'

  // scan the fixture (recursive: 3 files across a subfolder, two of them byte-identical)
  const scan = await win.evaluate(() => window.sw.triage.scan())
  result.scanned = scan.total // launch scan already indexed everything: this manual scan must find 4 files (3 primary incl. nested + PRE), 0 new
  result.recursiveOk = scan.total === 4 && scan.indexed === 0

  const all0 = (await win.evaluate(() => window.sw.triage.list('', 'all', 'date-desc', 50, 0))).items
  result.undecidedAfterScan = (await win.evaluate(() => window.sw.triage.list('', 'undecided'))).counts.undecided
  // unique React keys: 3 distinct files but only 2 distinct content hashes (two.png == dup.png)
  result.distinctPaths = new Set(all0.map((i) => i.relPath)).size
  result.distinctHashes = new Set(all0.map((i) => i.hash)).size

  // render check: force the UI to re-list (switch to All), then confirm ALL THREE cards render
  // (regression: cards keyed by content hash collided for duplicates → ghost cards) AND have real
  // height (earlier regression: aspect-ratio thumb collapsed the flex card to ~2px)
  await win.locator('.triage-controls .scope-tab', { hasText: 'All' }).click()
  await win.waitForTimeout(600)
  result.cardsRendered = await win.locator('.triage-card').count()
  result.cardHeightOk = await win.evaluate(() => {
    const c = document.querySelector('.triage-card')
    return c ? c.getBoundingClientRect().height > 100 : false
  })

  // group-by-date must stay a 6-column grid (regression: it collapsed to a 1-col list because
  // `1fr` tracks couldn't shrink below the filename width)
  await win.locator('.triage-controls .toggle input').check()
  await win.waitForTimeout(500)
  result.groupCols = await win.evaluate(() => {
    const g = document.querySelector('.triage-group .triage-grid')
    return g ? getComputedStyle(g).gridTemplateColumns.split(/\s+/).filter(Boolean).length : 0
  })
  await win.locator('.triage-controls .toggle input').uncheck()
  await win.waitForTimeout(300)

  // stage two items via select — NOTHING should reach the well yet (stage-then-import flow)
  // all0 is sorted date-desc: all0[0]=one.png (2024), all0[1]=dup.png (2022), all0[2]=two.png (2020)
  await win.evaluate((h) => window.sw.triage.decide(h, 'select'), all0[0].hash)
  await win.evaluate((h) => window.sw.triage.decide(h, 'select'), all0[1].hash)
  result.selectedCount = (await win.evaluate(() => window.sw.triage.list('', 'selected'))).counts.selected
  const { readdirSync, existsSync } = await import('node:fs')
  // 'images' subdir confirmed from well.ts (ingestScreenshot writes <well>/images/<slug>--<id>.<ext>)
  const wellImages = join(wellRoot, 'images')
  result.wellEmptyBeforeImport = !existsSync(wellImages) || readdirSync(wellImages).length === 0

  // exclude one of the DUPLICATES → both byte-identical files share the hash-keyed decision
  // (this overrides the 'selected' state for that hash, leaving only one.png staged)
  const twoItem = all0.find((i) => i.filename === 'two.png')
  await win.evaluate((h) => window.sw.triage.decide(h, 'exclude'), twoItem.hash)
  const after = await win.evaluate(() => window.sw.triage.list('', 'all'))
  result.excludedCount = after.counts.excluded // two.png + dup.png (shared content hash)
  result.undecidedCount = after.counts.undecided
  result.includedBeforeImport = after.counts.included

  // import all staged items → one.png is promoted to the well; dup.png/two.png hash is excluded so skipped
  const imp = await win.evaluate(() => window.sw.triage.importSelected([]))
  result.imported = imp.imported
  result.wellHasImagesAfterImport = existsSync(wellImages) && readdirSync(wellImages).length >= 1
  result.includedAfterImport = (await win.evaluate(() => window.sw.triage.list('', 'all'))).counts.included

  // date sort: newest-first vs oldest-first must flip, and every item carries a YYYY-MM-DD date
  const desc = await win.evaluate(() => window.sw.triage.list('', 'all', 'date-desc'))
  const asc = await win.evaluate(() => window.sw.triage.list('', 'all', 'date-asc'))
  result.datesOk = desc.items.every((i) => /^\d{4}-\d{2}-\d{2}$/.test(i.date))
  result.dateSortFlips = desc.items[0].relPath === asc.items[asc.items.length - 1].relPath && desc.items[0].date >= desc.items[1].date

  // capture inbox: files dropped into the extra sources appear without pressing Scan, carrying
  // the app/window parsed from the name; non-screenshot Desktop files are ignored.
  const CS = 'CleanShot 2026-10-08 at 0801 from Google Chrome with TalkWeaver Layout Showcase.png'
  const GREEN = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg+M/wHwAEAQH/cetH5QAAAABJRU5ErkJggg=='
  const YELLOW = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEBgIApD5fRAAAAABJRU5ErkJggg=='
  const droppedAt = performance.now()
  writeFileSync(join(second, CS), Buffer.from(GREEN, 'base64'))
  const DESKTOP = 'Screenshot 2026-10-09 at 10.05.01.png'
  writeFileSync(join(desk, 'notes.png'), Buffer.from(BLUE, 'base64'))
  writeFileSync(join(desk, DESKTOP), Buffer.from(YELLOW, 'base64'))
  // Allow one full safety-net interval plus time to index and relist the fixture rows.
  const { items: watchedRows, error: watchedRowsError } = await waitForTriageRows(
    win, [{ filename: CS, source: second }, { filename: DESKTOP, source: desk }], 85_000
  )
  result.automaticDiscoveryMs = Math.round(performance.now() - droppedAt)
  if (watchedRowsError) result.watchedRowsError = watchedRowsError
  const watched = watchedRows.filter((x) => x.filename !== PRE && (x.source === second || x.source === desk))
  const cs = watched.find((x) => x.filename === CS)
  result.watchedAppears = !watchedRowsError && watched.length === 2
  result.parsedFields = Boolean(cs) && cs.app === 'Google Chrome' && cs.windowTitle === 'TalkWeaver Layout Showcase' && cs.takenAt === '2026-10-08T08:01:00' && cs.date === '2026-10-08'
  result.desktopOthersIgnored = !watched.some((x) => x.filename === 'holiday.png' || x.filename === 'notes.png')
  // manual scan still works and covers all sources without disturbing the watched rows
  const rescan = await win.evaluate(() => window.sw.triage.scan())
  result.manualScanOk = rescan.ok && rescan.total === 6

  pass =
    result.watchedAppears &&
    result.parsedFields &&
    result.desktopOthersIgnored &&
    result.manualScanOk &&
    result.panelOpened &&
    result.scanned === 4 &&
    result.launchScanPicksUp &&
    result.recursiveOk &&
    result.undecidedAfterScan === 4 &&
    result.distinctPaths === 4 &&
    result.distinctHashes === 3 &&
    result.cardsRendered === 4 &&
    result.cardHeightOk &&
    result.groupCols === 6 &&
    result.selectedCount === 2 && // unique hashes: one.png + (dup.png|two.png share a hash)
    result.includedBeforeImport === 0 &&
    result.wellEmptyBeforeImport &&
    result.excludedCount === 2 &&
    result.undecidedCount === 1 && // PRE
    result.imported >= 1 &&
    result.wellHasImagesAfterImport &&
    result.includedAfterImport >= 1 &&
    result.datesOk &&
    result.dateSortFlips
} catch (e) {
  result.error = String(e)
} finally {
  await app.close()
}
out({ ...result, pass })
finish(pass ? null : result.error || result.launchRowsError || result.watchedRowsError || failedChecks(result) || 'Triage fixture assertions failed')
