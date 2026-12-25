import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { build as viteBuild, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// @app-patterns/* are bundled (not left as node_modules files): they are installed from vendored tarballs by file: path, and electron-builder
// copies those as plain files with whatever transitive versions it finds. The Settings window is sandboxed, so
// its preload cannot require packages either.
const BUNDLED = ['@app-patterns/commands', '@app-patterns/settings', '@app-patterns/settings-electron', '@app-patterns/settings-react', '@app-patterns/updates']

// The Settings window's preload is sandboxed: it may require nothing but electron, so it must be one file.
// Built as its own bundle after the other preloads (as a third input, rollup would split the window.sw
// bridge it shares with index.ts into a chunk the sandbox cannot load).
function settingsPreload(outDir: string): Plugin {
  return {
    name: 'slidewell-settings-preload',
    apply: 'build',
    async closeBundle() {
      await viteBuild({
        configFile: false,
        logLevel: 'warn',
        build: {
          outDir: resolve(__dirname, outDir, 'preload'),
          emptyOutDir: false,
          minify: false,
          lib: { entry: resolve(__dirname, 'src/preload/settings.ts'), formats: ['cjs'], fileName: () => 'settings.js' },
          rollupOptions: { external: ['electron'] }
        }
      })
    }
  }
}

/**
 * The folder of the package a bundled module belongs to; undefined for the app's own source and virtual modules.
 * A linked package (file:../…) resolves to its real folder outside node_modules, so there the nearest
 * package.json with a name decides.
 */
function packageRoot(id: string): string | undefined {
  const file = id.replace(/^\0/u, '').replace(/\?.*$/su, '').replaceAll('\\', '/')
  const installed = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//u.exec(file)?.[1]
  if (installed) return existsSync(resolve(installed, 'package.json')) ? installed : undefined
  if (!isAbsolute(file)) return undefined
  for (let folder = dirname(file); folder !== dirname(folder); folder = dirname(folder)) {
    const manifest = resolve(folder, 'package.json')
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).name) return resolve(folder) === realpathSync(__dirname) ? undefined : folder
  }
  return undefined
}

type PackageManifest = { name: string; version: string; license?: unknown; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }
const manifestOf = (root: string): PackageManifest => JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))

/**
 * `roots` and every package they depend on, all the way down. A package can come ready-packed, with the code of its
 * dependencies inside its own file (onnxruntime-web's builds hold onnxruntime-common), and then those are no modules
 * of ours. So some are listed whose code is not in the app, which does no harm.
 * Each is looked for as its own asker finds it, so a nested version is found before the shared one.
 */
function withDependencies(roots: Iterable<string>, app: string): Set<string> {
  const found = new Set<string>()
  const queue = [...roots].map((root) => realpathSync(root))
  for (let root = queue.pop(); root !== undefined; root = queue.pop()) {
    if (found.has(root)) continue
    found.add(root)
    const { name, dependencies, optionalDependencies } = manifestOf(root)
    for (const wanted of Object.keys({ ...dependencies, ...optionalDependencies })) {
      const installed = installedFor(root, wanted) ?? installedFor(app, wanted) // the app's own, for a linked package
      if (installed) queue.push(realpathSync(installed))
      else if (!optionalDependencies?.[wanted]) throw new Error(`${name} depends on ${wanted}, which is not installed: its licence cannot be listed.`)
    }
  }
  return found
}
function installedFor(from: string, name: string): string | undefined {
  for (let folder = from; ; folder = dirname(folder)) {
    const root = resolve(folder, 'node_modules', name)
    if (existsSync(resolve(root, 'package.json'))) return root
    if (folder === dirname(folder)) return undefined
  }
}

// Packages bundled into out/ are devDependencies, so no raw copy (or its licence file) ships. Their notices go here.
export function bundledLicences(): Plugin {
  let sourceRoot: string
  return {
    name: 'slidewell-bundled-licences',
    apply: 'build',
    configResolved(config) { sourceRoot = config.root },
    generateBundle(_options, bundle) {
      const roots = new Set<string>()
      // Assets add what stylesheets link to, which are not modules.
      const assets = Object.values(bundle).flatMap((file) => file.type === 'asset' ? file.originalFileNames.map((name) => resolve(sourceRoot, name)) : [])
      for (const id of [...this.getModuleIds(), ...assets]) {
        const root = packageRoot(id)
        if (root) roots.add(root)
      }
      const notices = [...withDependencies(roots, sourceRoot)].map((root) => {
        const { name, version, license } = manifestOf(root)
        const texts = readdirSync(root).filter((file) => /^(?:licen[cs]e|copying|notice)/iu.test(file) && statSync(resolve(root, file)).isFile()).sort()
        return [`${name} ${version} (${typeof license === 'string' ? license : 'see text'})`, ...texts.map((file) => readFileSync(resolve(root, file), 'utf8').trim())].join('\n\n')
      })
      this.emitFile({ type: 'asset', fileName: 'third-party-licences.txt', source: [...new Set(notices)].sort().join(`\n\n${'-'.repeat(80)}\n\n`) + '\n' })
    }
  }
}

export function slideWellConfig(outDir: string, updateFixture = false) {
  return defineConfig({
    main: {
      define: { __SLIDEWELL_UPDATE_FIXTURE__: JSON.stringify(updateFixture) },
      plugins: [externalizeDepsPlugin({ exclude: BUNDLED }), bundledLicences()],
      build: {
        outDir: resolve(__dirname, outDir, 'main'),
        rollupOptions: {
          input: {
            index: resolve(__dirname, 'src/main/index.ts')
          }
        }
      }
    },
    preload: {
      plugins: [externalizeDepsPlugin({ exclude: BUNDLED }), settingsPreload(outDir)],
      build: {
        outDir: resolve(__dirname, outDir, 'preload'),
        rollupOptions: {
          input: {
            index: resolve(__dirname, 'src/preload/index.ts'),
            // the hidden picture-search window (src/main/picture-search/webgpu-embedder.ts)
            embedder: resolve(__dirname, 'src/preload/embedder.ts')
          }
        }
      }
    },
    renderer: {
      root: resolve(__dirname, 'src/renderer'),
      build: {
        outDir: resolve(__dirname, outDir, 'renderer'),
        rollupOptions: {
          input: {
            index: resolve(__dirname, 'src/renderer/index.html'),
            settings: resolve(__dirname, 'src/renderer/settings.html')
          }
        }
      },
      plugins: [react(), bundledLicences()]
    }
  })
}

export default slideWellConfig('out')
