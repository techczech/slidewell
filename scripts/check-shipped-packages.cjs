// electron-builder afterPack hook: fails the build when the packaged app holds a node_modules package that
// nothing in out/main or out/preload loads. Everything the screens use is bundled into out/renderer, so such a
// package is dead weight: it belongs in devDependencies. Peer dependencies do not count as a reason to ship.
const { existsSync, readdirSync, readFileSync } = require('node:fs')
const { builtinModules } = require('node:module')
const { join } = require('node:path')

const scripts = (dir) => readdirSync(dir, { recursive: true }).filter((file) => /\.[cm]?js$/.test(file)).map((file) => join(dir, file))

/** Package folders under `modules`, as names, nested copies included ("a", "@s/b", "a/node_modules/c"). */
function shippedPackages(modules, prefix = '') {
  if (!existsSync(modules)) return []
  return readdirSync(modules).filter((name) => !name.startsWith('.')).flatMap((name) =>
    name.startsWith('@') ? readdirSync(join(modules, name)).map((child) => `${name}/${child}`) : [name]
  ).flatMap((name) => [prefix + name, ...shippedPackages(join(modules, name, 'node_modules'), `${prefix}${name}/node_modules/`)])
}

function unneededPackages(app) {
  const modules = join(app, 'node_modules')
  const shipped = new Set(shippedPackages(modules))
  const needed = new Set()
  const visit = (name, from) => {
    // Node's lookup: the asker's own node_modules first, then each one above it.
    for (let base = from; ; base = base.slice(0, Math.max(0, base.lastIndexOf('/node_modules/')))) {
      const found = base ? `${base}/node_modules/${name}` : name
      if (shipped.has(found)) {
        if (needed.has(found)) return
        needed.add(found)
        const { dependencies, optionalDependencies } = JSON.parse(readFileSync(join(modules, found, 'package.json'), 'utf8'))
        for (const next of Object.keys({ ...dependencies, ...optionalDependencies })) visit(next, found)
        return
      }
      if (!base) return
    }
  }
  for (const file of ['out/main', 'out/preload'].flatMap((dir) => scripts(join(app, dir)))) {
    for (const [, request] of readFileSync(file, 'utf8').matchAll(/\b(?:require|require\.resolve|import)\(\s*["']([^"'./][^"']*)["']/g)) {
      const name = request.split('/').slice(0, request.startsWith('@') ? 2 : 1).join('/')
      if (!name.startsWith('node:') && !builtinModules.includes(name)) visit(name, '')
    }
  }
  return [...shipped].filter((name) => !needed.has(name))
}

module.exports = async ({ appOutDir, packager }) => {
  const app = join(packager.getResourcesDir(appOutDir), 'app')
  const unneeded = unneededPackages(app)
  if (unneeded.length) throw new Error(`The packaged app ships packages that main and preload never load: ${unneeded.join(', ')}. Move them to devDependencies.`)
}
module.exports.unneededPackages = unneededPackages
