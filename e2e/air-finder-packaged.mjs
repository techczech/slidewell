import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { accessSync, constants, mkdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const [binary, scratch, port] = process.argv.slice(2)
assert(binary && scratch && port, 'Usage: node e2e/air-finder-packaged.mjs <executable> <fresh scratch path> <test browser port>')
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
await runFinderJourney({ root, browserPort, executable })
