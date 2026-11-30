import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { launchHidden } from './support/scratch.mjs'
import { makeFinderFixture, OTHER_SLIDE, SHOWN_SLIDE, SHOWN_WELL } from './support/finder-fixture.mjs'

function query(socketPath, browserPort, path) {
  return new Promise((resolve, reject) => {
    request({ socketPath, path, headers: { Host: `127.0.0.1:${browserPort}` }, timeout: 20_000 }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => resolve({ response: res, bytes: Buffer.concat(chunks) }))
    }).on('error', reject).on('timeout', function () { this.destroy(new Error('Request timed out')) }).end()
  })
}

export async function runFinderJourney({ root, browserPort, executable, prepareRelated, checkAir = false }) {
  const profile = join(root, 'profile')
  const home = join(root, 'home')
  const socket = join(root, 'finder.sock')
  const config = join(root, 'finder.json')
  assert(Buffer.byteLength(join(profile, 'picture-query.sock')) <= 103, 'Use a shorter scratch path')
  const { scope, bytes } = await makeFinderFixture(root)
  mkdirSync(profile, { mode: 0o700 })
  writeFileSync(join(profile, 'config.json'), JSON.stringify({
    archiveRoot: scope.archiveRoot, wellRoot: scope.wellRoot,
    othersArchiveRoot: join(root, 'no-others'), vaultRoot: join(root, 'no-vault'),
    screenshotRoot: join(root, 'no-captures'), conversionsRoot: join(root, 'no-conversions'),
    pictureSearch: { paused: true }
  }))
  const checkRelated = await prepareRelated?.({ scope, profile })
  const meaningVerified = Boolean(checkRelated)
  writeFileSync(config, JSON.stringify({ ...scope, socketPath: socket, browserPort, meaningVerified }), { mode: 0o600 })

  if (executable) {
    console.log('Disposable packaged launch', {
      executable, userData: profile, home, archive: scope.archiveRoot, well: scope.wellRoot, socket, browserPort
    })
    console.log('Fresh private fixture paths and test bundle identity are separate from installed SlideWell. Finder listens on the Unix socket only.')
  }
  const app = await launchHidden(profile, home, { args: [`--air-finder-config=${config}`], isolatePreferences: true })
  try {
    const deadline = Date.now() + 15_000
    while (!existsSync(socket) && Date.now() < deadline) await delay(50)
    assert(existsSync(socket), 'Finder endpoint did not start')

    if (executable) {
      const window = await app.firstWindow({ timeout: 15_000 })
      await window.waitForLoadState('domcontentloaded', { timeout: 15_000 })
      const runtime = await app.evaluate(({ app, BrowserWindow }) => ({
        packaged: app.isPackaged,
        executable: app.getPath('exe'),
        userData: app.getPath('userData'),
        visible: BrowserWindow.getAllWindows().some((window) => window.isVisible())
      }))
      assert.deepEqual(runtime, { packaged: true, executable, userData: profile, visible: false })
    }

    const local = (url) => query(socket, browserPort, url)
    const describe = await local('/api/library')
    assert.equal(describe.response.statusCode, 200)
    assert.equal(JSON.parse(describe.bytes).meaning, meaningVerified)
    const response = await local('/api/search?mode=words&q=lantern')
    assert.equal(response.response.statusCode, 200, response.bytes.toString())
    const { items } = JSON.parse(response.bytes)
    assert.deepEqual(items.map(({ itemId }) => itemId), [SHOWN_SLIDE, OTHER_SLIDE, `well:${SHOWN_WELL}`])
    const coastal = await local('/api/search?mode=words&q=coastal')
    assert.equal(coastal.response.statusCode, 200)
    const coastalItems = JSON.parse(coastal.bytes).items
    assert.deepEqual(coastalItems.map(({ itemId }) => itemId).sort(), [
      'slide:fixture-deck-1#2', 'slide:fixture-deck-2#2'
    ])
    const image = items.find((item) => item.itemId === `well:${SHOWN_WELL}`)
    const previewPath = `/api/preview/${image.ref}`
    const preview = await local(previewPath)
    assert.equal(preview.response.statusCode, 200)
    assert.equal(preview.response.headers['content-type'], 'image/webp')
    assert.equal(preview.bytes.toString('ascii', 8, 12), 'WEBP')
    assert.deepEqual((await local(previewPath)).bytes, preview.bytes)
    const download = await local(`/api/download/${image.ref}`)
    assert.equal(download.response.statusCode, 200)
    assert.deepEqual(download.bytes, bytes)
    await checkRelated?.({ app, local, words: items, coastal: coastalItems })
    if (checkAir) runAirForward(socket, browserPort)
  } finally {
    await app.close()
  }
  assert(!existsSync(socket), 'Finder endpoint survived app shutdown')
  console.log(`PASS: hidden ${executable ? 'packaged' : 'source-build'} app, private socket, Words, planned scope, preview, original bytes and shutdown`)
}

function runAirForward(socket, browserPort) {
  const output = execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6',
    '-o', 'ExitOnForwardFailure=yes', '-R', `127.0.0.1:${browserPort}:${socket}`, 'air', 'python3 -'
  ], { input: `
import hashlib, json, time, urllib.request
base = 'http://127.0.0.1:${browserPort}'

def get(path):
    t = time.monotonic()
    with urllib.request.urlopen(base + path, timeout=20) as r:
        data = r.read()
        return data, dict(r.headers), int((time.monotonic() - t) * 1000)

doc, _, _ = get('/')
assert b'SlideWell Air finder' in doc
items, _, query_ms = get('/api/search?mode=words&q=lantern')
item = next(i for i in json.loads(items)['items'] if i['itemId'] == 'well:${SHOWN_WELL}')
ref = item['ref']
preview, _, preview_ms = get('/api/preview/' + ref)
download, headers, _ = get('/api/download/' + ref)
assert hashlib.sha256(download).hexdigest() == headers['X-SlideWell-SHA256']
print(json.dumps(dict(query_ms=query_ms, preview_ms=preview_ms, preview_bytes=len(preview), download_bytes=len(download))))
`, encoding: 'utf8', timeout: 45_000, stdio: ['pipe', 'pipe', 'ignore'] })
  console.log('PASS: Air over tailnet SSH', output.trim())
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  const scratch = process.env.SLIDEWELL_FINDER_SCRATCH
  assert(scratch && /^\/tmp\/swf\.[A-Za-z0-9]+$/.test(scratch), 'Specify a fresh /tmp/swf.XXXXXX scratch directory')
  assert(!process.env.SLIDEWELL_E2E_EXECUTABLE, 'Use e2e/air-finder-packaged.mjs for a packaged build')
  await runFinderJourney({
    root: realpathSync(scratch), browserPort: 8870, checkAir: process.env.SLIDEWELL_FINDER_TEST_AIR === '1'
  })
}
