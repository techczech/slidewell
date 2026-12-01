import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, createReadStream, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const [binary, scratch, port, flag, modelPath, ...extra] = process.argv.slice(2)
assert(binary && scratch && port && !extra.length && (!flag || (['--related', '--recovery'].includes(flag) && modelPath)),
  'Usage: node e2e/air-finder-packaged.mjs <executable> <fresh scratch path> <test browser port> [--related|--recovery <verified model cache>]')
const browserPort = Number(port)
assert(Number.isInteger(browserPort) && browserPort >= 1024 && browserPort <= 65535 && browserPort !== 8870,
  'Specify a test browser port distinct from the Air finder port')

// Build the normal app with Electron Builder's mac dir target, using this dedicated app ID
// and product name, with identity null, notarize false and --publish never.
const bundleName = 'SlideWell Finder Test'
const bundleId = 'net.dominiklukes.slidewell.findertest'
const suffix = join(bundleName + '.app', 'Contents', 'MacOS', bundleName)
const requested = resolve(binary)
assert(requested.endsWith('/' + suffix), 'Specify the executable of a disposable SlideWell Finder Test package')
const executable = realpathSync(requested)
assert(executable.endsWith('/' + suffix) && !executable.startsWith('/Applications/'),
  'Packaged executable must resolve to a disposable bundle outside /Applications')
assert(statSync(executable).isFile(), 'Packaged executable must be a file')
accessSync(executable, constants.X_OK)
const info = join(dirname(dirname(executable)), 'Info.plist')
const id = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', info], { encoding: 'utf8' }).trim()
assert.equal(id, bundleId, 'Use a bundle with the dedicated finder test identity')

mkdirSync(resolve(scratch), { mode: 0o700 })
const root = realpathSync(scratch)
process.env.SLIDEWELL_E2E_EXECUTABLE = executable
const { runFinderJourney } = await import('./air-finder.mjs')
if (flag) {
  const { MODEL_DIM } = await import('../src/main/picture-search/model-manifest.ts')
  const { copyCachedPictureModel, readVerifiedPictureModel } = await import('./support/cached-picture-model.mjs')
  const { finish } = await import('./support/result.mjs')
  const model = readVerifiedPictureModel(modelPath)
  const fixture = await import('./support/finder-fixture.mjs')
  await runFinderJourney({
    root, browserPort, executable,
    prepareRelated({ scope, profile }) {
      copyCachedPictureModel(model, profile)
      const indexPath = fixture.seedFinderVectors(scope, MODEL_DIM, { leaveSeedUnindexed: true })
      return flag === '--recovery'
        ? (journey) => checkPackagedRecovery(journey, fixture)
        : (journey) => checkPackagedRelated(journey, indexPath, fixture)
    }
  })
  finish(null)
} else {
  await runFinderJourney({ root, browserPort, executable })
}

async function indexHashes(file) {
  const hashes = []
  for (const path of [file, file + '-wal']) {
    if (!existsSync(path)) {
      hashes.push(null)
      continue
    }
    const hash = createHash('sha256')
    for await (const bytes of createReadStream(path)) hash.update(bytes)
    hashes.push(hash.digest('hex'))
  }
  return hashes
}

async function checkPackagedRelated({ app, local, words, coastal }, indexPath, fixture) {
  const { OTHER_SLIDE, SECOND_OTHER_SLIDE, SHOWN_SLIDE, SHOWN_WELL, UNINDEXED_SLIDE } = fixture
  const wellId = `well:${SHOWN_WELL}`
  const relatedPath = (item) => `/api/related/${item.ref}`
  const seed = words.find(({ itemId }) => itemId === SHOWN_SLIDE)
  const unindexed = coastal.find(({ itemId }) => itemId === UNINDEXED_SLIDE)
  await waitForPausedIndex(app)
  const before = await indexHashes(indexPath)

  await app.evaluate(({ app, BrowserWindow }) => {
    const stamp = () => performance.timeOrigin + performance.now()
    const { Worker } = process.getBuiltinModule('node:worker_threads')
    const post = Worker.prototype.postMessage
    const probe = {
      started: null, replied: null, threadId: null, extraWindows: 0,
      embedderOpen: BrowserWindow.getAllWindows().some((window) => window.webContents.getURL().startsWith('swembed:'))
    }
    let dispatched
    probe.dispatched = new Promise((resolve) => { dispatched = resolve })
    const countWindow = () => { probe.extraWindows++ }
    app.on('browser-window-created', countWindow)
    Worker.prototype.postMessage = function (message, ...args) {
      if (message?.imageId && probe.started === null) {
        probe.started = stamp()
        probe.threadId = this.threadId
        this.prependOnceListener('message', () => { probe.replied = stamp() })
        dispatched()
      }
      return post.call(this, message, ...args)
    }
    probe.restore = () => {
      Worker.prototype.postMessage = post
      app.off('browser-window-created', countWindow)
    }
    globalThis.packagedRelatedProbe = probe
  })

  try {
    const ranked = local(relatedPath(seed))
    await Promise.race([
      app.evaluate(() => globalThis.packagedRelatedProbe.dispatched),
      ranked.then(() => { throw new Error('Related completed before the worker dispatch was observed') })
    ])
    const concurrentWords = await local('/api/search?mode=words&q=lantern')
    const wordsFinished = performance.timeOrigin + performance.now()
    assert.equal(concurrentWords.response.statusCode, 200)
    assert.deepEqual(JSON.parse(concurrentWords.bytes).items.map(({ itemId }) => itemId), [SHOWN_SLIDE, OTHER_SLIDE, wellId])

    const result = await ranked
    assert.equal(result.response.statusCode, 200, result.bytes.toString())
    const rankedIds = JSON.parse(result.bytes).items.map(({ itemId }) => itemId)
    assert.deepEqual(rankedIds, [wellId, OTHER_SLIDE, SECOND_OTHER_SLIDE])
    const refusal = await local(relatedPath(unindexed))
    assert.equal(refusal.response.statusCode, 404)
    assert.deepEqual(JSON.parse(refusal.bytes), { error: 'This item has no picture index entry yet' })
    const { started, replied, threadId, extraWindows, embedderOpen } = await app.evaluate(() => {
      const { started, replied, threadId, extraWindows, embedderOpen } = globalThis.packagedRelatedProbe
      return { started, replied, threadId, extraWindows, embedderOpen }
    })
    assert(threadId > 0 && started <= wordsFinished && wordsFinished <= replied,
      'Words must finish while the real Related worker is ranking')
    assert(!embedderOpen && extraWindows === 0, 'Related must use stored vectors without starting an embedder window')
    assert.deepEqual(await indexHashes(indexPath), before, 'Related changed the picture index or its WAL')
    console.log('PASS: packaged Related order, concurrent Words, unindexed seed, unchanged index and no inference', {
      rankedIds, relatedWorkerMs: Math.round(replied - started), wordsFinishedMs: Math.round(wordsFinished - started), threadId
    })
  } finally {
    await app.evaluate(() => globalThis.packagedRelatedProbe.restore())
  }
}

async function waitForPausedIndex(app) {
  const window = await app.firstWindow()
  await window.waitForFunction(async () => (await globalThis.sw?.picture.status())?.index.phase === 'paused')
}

async function stallFirstRelatedReply(app) {
  await app.evaluate(() => {
    const { Worker } = process.getBuiltinModule('node:worker_threads')
    const post = Worker.prototype.postMessage
    let stalled, emit, terminate, heldReply, retirement, release
    const proof = { firstThread: null, replacementThread: null, terminateCalls: 0, staleUnindexed: false, replayed: false }

    // Keep the real first worker's reply at the main-process message boundary. Delay its native
    // termination until the replacement has a pending request so the retired listener sees it.
    Worker.prototype.postMessage = function (message, ...args) {
      if (!message?.imageId) return post.call(this, message, ...args)
      if (!stalled) {
        stalled = this
        proof.firstThread = this.threadId
        emit = this.emit
        terminate = this.terminate
        this.emit = function (event, ...values) {
          if (event === 'message') {
            heldReply = values[0]
            return true
          }
          return emit.call(this, event, ...values)
        }
        this.terminate = function () {
          proof.terminateCalls++
          return retirement ??= new Promise((resolve, reject) => {
            release = () => {
              release = undefined
              terminate.call(stalled).then(resolve, reject)
            }
          })
        }
      } else if (this !== stalled && proof.replacementThread === null) {
        proof.replacementThread = this.threadId
        proof.staleUnindexed = heldReply?.hits === null
        if (heldReply !== undefined) proof.replayed = emit.call(stalled, 'message', heldReply)
        release?.()
      }
      return post.call(this, message, ...args)
    }
    globalThis.packagedFinderRecovery = {
      async result() {
        await retirement
        return proof
      },
      async restore() {
        Worker.prototype.postMessage = post
        if (!stalled) return
        stalled.emit = emit
        stalled.terminate = terminate
        release?.()
        await retirement
      }
    }
  })
}

async function checkPackagedRecovery({ app, local, words, coastal }, fixture) {
  const { OTHER_SLIDE, SECOND_OTHER_SLIDE, SHOWN_SLIDE, SHOWN_WELL, UNINDEXED_SLIDE } = fixture
  const relatedPath = (item) => `/api/related/${item.ref}`
  const seed = words.find(({ itemId }) => itemId === SHOWN_SLIDE)
  const unindexed = coastal.find(({ itemId }) => itemId === UNINDEXED_SLIDE)
  await waitForPausedIndex(app)
  await stallFirstRelatedReply(app)
  try {
    const started = performance.now()
    const refusal = await local(relatedPath(unindexed))
    const elapsed = Math.round(performance.now() - started)
    assert.equal(refusal.response.statusCode, 503, refusal.bytes.toString())
    assert.deepEqual(JSON.parse(refusal.bytes), { error: 'Library or index unavailable on the host. Try again.' })
    assert(elapsed >= 4_900 && elapsed <= 6_000, `Expected the five-second Related deadline, observed ${elapsed} ms`)

    const response = await local(relatedPath(seed))
    assert.equal(response.response.statusCode, 200, response.bytes.toString())
    const rank = JSON.parse(response.bytes).items.map(({ itemId }) => itemId)
    assert.deepEqual(rank, [`well:${SHOWN_WELL}`, OTHER_SLIDE, SECOND_OTHER_SLIDE])
    const proof = await app.evaluate(() => globalThis.packagedFinderRecovery.result())
    assert.equal(proof.terminateCalls, 1)
    assert(proof.firstThread > 0 && proof.replacementThread > 0)
    assert.notEqual(proof.firstThread, proof.replacementThread)
    assert(proof.staleUnindexed && proof.replayed, 'The retired listener must see the real late reply')
    console.log('PASS: packaged Related 503, replacement rank and ignored late reply', { elapsed, rank, ...proof })
  } finally {
    await app.evaluate(() => globalThis.packagedFinderRecovery.restore())
  }
}
