import { describe, it, expect, afterAll, vi } from 'vitest'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, realpathSync, symlinkSync, cpSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createTalkUsageService, type TalkUsageDeps, type TalkUsageService } from '../src/main/talk-usage-service'
import { EventEmitter } from 'node:events'
import { install as installArchiveSearch } from '../src/main/archive-search-ipc'
import type { AppHandle } from '../src/main/app-handle'
import { run } from '../src/main/sqlite'
import { ensureWell } from '../src/main/well'
import { loadUsage, scanTalkUsage, type ScanOutcome, type UsageMap } from '../src/main/talk-usage'

const { nativeWatch, read, list, usageScript } = vi.hoisted(() => ({
  nativeWatch: vi.fn(), read: vi.fn(), list: vi.fn(), usageScript: vi.fn<(file: string, script: string) => string | undefined>()
}))
vi.mock('electron', () => ({ clipboard: {}, nativeImage: {}, shell: {} }))
vi.mock('node:fs', async (load) => {
  const actual = await load<typeof import('node:fs')>()
  return {
    ...actual, watch: nativeWatch,
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
      list(args[0])
      return actual.readdirSync(...args)
    },
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      read(args[0])
      return actual.readFileSync(...args)
    }
  }
})
vi.mock('../src/main/sqlite', async (load) => {
  const actual = await load<typeof import('../src/main/sqlite')>()
  return {
    ...actual,
    runScript: (file: string, script: string, timeout: number) =>
      actual.runScript(file, usageScript(file, script) ?? script, timeout)
  }
})

const scratch = realpathSync(mkdtempSync(join(__dirname, '.scratch-service-')))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
let n = 0
const fresh = (name: string): string => { const d = join(scratch, `${name}-${++n}`); mkdirSync(d, { recursive: true }); return d }

const gate = (): { wait: Promise<void>; open: () => void } => {
  let open: () => void = () => undefined
  const wait = new Promise<void>((r) => { open = r })
  return { wait, open }
}
const usageFor = (vault: string): UsageMap => new Map([[vault, [{ title: vault, relPath: 'x-outline.md', slide: 1 }]]])
const ok: ScanOutcome = { status: 'ok', poolKey: '', summary: { talks: 1, references: 1, images: 1 } }

/** A service over fake I/O: real folders (so the containment check passes), recorded watchers and writes. */
function harness(over: Partial<TalkUsageDeps> = {}) {
  const well = fresh('well')
  const cfg = { vault: null as string | null }
  const watchers: Array<{ vault: string; live: boolean }> = []
  const log: string[] = []
  const notes: Array<{ ok: boolean; reason: string }> = []
  const svc = createTalkUsageService({
    wellRoot: () => well,
    vaultRoot: () => cfg.vault,
    watch: (vault) => { const w = { vault, live: true }; watchers.push(w); return { close: () => { w.live = false } } },
    notify: (r) => { notes.push(r) },
    log: (m) => { log.push(m) },
    load: async (_w, v) => usageFor(v),
    scan: async () => ok,
    ...over
  })
  return { svc, well, cfg, watchers, log, notes, live: () => watchers.filter((w) => w.live).map((w) => w.vault) }
}

describe('talk usage service: one queue for switches and scans', () => {
  it.each([false, true])('only reuses the same vault’s saved map before the first scan on reopen (vault replaced: %s)', async (replaceVault) => {
    const vault = fresh('restart-vault')
    const well = fresh('restart-well')
    const id = 'aaaaaaa'
    const outline = 'sample-outline.md'
    const before = { title: 'First invented talk', relPath: outline, slide: 1 }
    const after = { ...before, title: 'Second invented talk' }
    const writeVault = (title: string): void => {
      mkdirSync(join(vault, '_assets'), { recursive: true })
      writeFileSync(join(vault, '_assets', `img-${id}.png`), 'invented')
      writeFileSync(join(vault, outline), `---\ntitle: ${title}\nauto_title_slide: false\n---\n\n### One\n![](assets/img-${id}.png)\n`)
    }
    const deps = {
      wellRoot: () => well,
      vaultRoot: () => vault,
      watch: () => ({ close: () => undefined }),
      notify: () => undefined
    }
    writeVault(before.title)
    const first = createTalkUsageService(deps)
    try {
      await first.sync()
      await first.idle()
      expect(first.usage().get(id)).toEqual([before])
      expect((await loadUsage(well, vault)).get(id)).toEqual([before])
    } finally {
      first.close()
    }

    if (replaceVault) {
      renameSync(vault, vault + '-first')
      writeVault(after.title)
    }
    const started = gate()
    const resume = gate()
    const publications: UsageMap[] = []
    const reopened = createTalkUsageService({
      ...deps,
      notify: () => { publications.push(reopened.usage()) },
      scan: async (...args) => {
        started.open()
        await resume.wait
        return scanTalkUsage(...args)
      }
    })
    try {
      await reopened.sync()
      await started.wait
      // The new scan cannot have affected either the notification or the map at this point.
      expect(publications).toHaveLength(1)
      expect(publications[0].get(id)).toEqual(replaceVault ? undefined : [before])
      expect(reopened.usage()).toBe(publications[0])
      resume.open()
      await reopened.idle()
      expect(reopened.usage().get(id)).toEqual([replaceVault ? after : before])
    } finally {
      resume.open()
      await reopened.idle()
      reopened.close()
    }
  })

  it('starts exactly one watcher and publishes real usage when the configured vault arrives after startup', async () => {
    vi.useFakeTimers()
    const vault = join(fresh('mount'), 'vault')
    const h = harness({ load: loadUsage, scan: scanTalkUsage })
    const stop = h.svc.startRecovery(() => () => undefined)
    try {
      h.cfg.vault = vault
      await h.svc.sync()
      await vi.advanceTimersByTimeAsync(120_000)
      await h.svc.idle()
      expect(h.watchers).toEqual([])
      expect(h.svc.usage().size).toBe(0)
      expect(h.log).toHaveLength(1)

      mkdirSync(join(vault, '_assets'), { recursive: true })
      writeFileSync(join(vault, '_assets', 'img-aaaaaaa.png'), 'invented')
      writeFileSync(join(vault, 'late-outline.md'), '---\ntitle: Late talk\nauto_title_slide: false\n---\n\n### One\n![](assets/img-aaaaaaa.png)\n')
      await vi.advanceTimersByTimeAsync(60_000)
      await h.svc.idle()
      const expected = [{ title: 'Late talk', relPath: 'late-outline.md', slide: 1 }]
      expect(h.svc.usage().get('aaaaaaa')).toEqual(expected)
      expect((await loadUsage(h.well, vault)).get('aaaaaaa')).toEqual(expected)
      await vi.advanceTimersByTimeAsync(120_000)
      await h.svc.idle()
      expect(h.watchers).toEqual([{ vault, live: true }])
    } finally {
      stop()
      h.svc.close()
      vi.useRealTimers()
    }
  })

  it('keeps a well.db that is refused on arrival off on subsequent checks', async () => {
    vi.useFakeTimers()
    const vault = join(fresh('mount'), 'vault')
    const load = vi.fn(async () => new Map())
    const scan = vi.fn(async () => ok)
    const h = harness({ load, scan })
    const stop = h.svc.startRecovery(() => () => undefined)
    try {
      h.cfg.vault = vault
      const db = join(h.well, 'well.db')
      const target = join(vault, 'uncreated.db')
      symlinkSync(target, db)
      await h.svc.sync()
      mkdirSync(vault)
      await vi.advanceTimersByTimeAsync(60_000)
      await h.svc.idle()
      expect(h.notes.at(-1)).toEqual({ ok: false, reason: 'db-refused' })
      expect(h.log.at(-1)).toContain('well.db is a symbolic link')
      expect(existsSync(target)).toBe(false)

      renameSync(db, join(h.well, 'parked-link'))
      await vi.advanceTimersByTimeAsync(120_000)
      await h.svc.idle()
      expect(h.watchers).toEqual([])
      expect(load).not.toHaveBeenCalled()
      expect(scan).not.toHaveBeenCalled()
      expect(h.svc.usage().size).toBe(0)
    } finally {
      stop()
      h.svc.close()
      vi.useRealTimers()
    }
  })

  it('publishes nothing for a late vault overtaken during its snapshot load', async () => {
    const waiting = join(fresh('mount'), 'vault')
    const newer = fresh('new-configured-vault')
    const g = gate()
    const load = vi.fn(async (_well: string, vault: string) => {
      if (vault === waiting) await g.wait
      return usageFor(vault)
    })
    const scan = vi.fn(async () => ok)
    const h = harness({ load, scan })
    const focus = new EventEmitter()
    const stop = h.svc.startRecovery((check) => {
      focus.on('focus', check)
      return () => focus.off('focus', check)
    })
    try {
      h.cfg.vault = waiting
      await h.svc.sync()
      mkdirSync(waiting)
      focus.emit('focus')
      expect(load).toHaveBeenCalledWith(h.well, waiting)

      h.cfg.vault = newer
      const switched = h.svc.sync()
      g.open()
      await switched
      await h.svc.idle()
      expect(h.watchers).toEqual([{ vault: newer, live: true }])
      expect(scan.mock.calls).toHaveLength(1)
      expect(scan).toHaveBeenCalledWith(h.well, newer, expect.any(Function), undefined)
      expect([...h.svc.usage().keys()]).toEqual([newer])
      expect(h.notes.filter((n) => n.ok)).toHaveLength(2) // B loaded and B scanned
    } finally {
      g.open()
      stop()
      h.svc.close()
    }
  })

  it.each(['database', 'vault'] as const)('discards a late snapshot when the %s is replaced at the same path', async (replaced) => {
    const vault = join(fresh('mount'), 'vault')
    const replacementWell = fresh('replacement-well')
    const firstRead = gate()
    const resume = gate()
    const published: string[] = []
    let loading = 0
    const load = async (well: string, root: string): Promise<UsageMap> => {
      const attempt = ++loading
      const snapshot = await loadUsage(well, root)
      if (attempt === 1) {
        firstRead.open()
        await resume.wait
      }
      return snapshot
    }
    const h = harness({
      load,
      notify: (result) => {
        if (result.ok) published.push(h.svc.usage().get('aaaaaaa')?.[0]?.title ?? 'empty')
      }
    })
    const writeOutline = (title: string): void => {
      mkdirSync(join(vault, '_assets'), { recursive: true })
      writeFileSync(join(vault, '_assets', 'img-aaaaaaa.png'), 'invented')
      writeFileSync(join(vault, 'late-outline.md'), `---\ntitle: ${title}\nauto_title_slide: false\n---\n\n### One\n![](assets/img-aaaaaaa.png)\n`)
    }
    const focus = new EventEmitter()
    const stop = h.svc.startRecovery((check) => {
      focus.on('focus', check)
      return () => focus.off('focus', check)
    })
    try {
      h.cfg.vault = vault
      await h.svc.sync()
      writeOutline('Before')
      expect((await scanTalkUsage(h.well, vault)).status).toBe('ok')
      focus.emit('focus')
      await firstRead.wait

      if (replaced === 'vault') renameSync(vault, vault + '-before')
      writeOutline('After')
      const writeWell = replaced === 'database' ? replacementWell : h.well
      expect((await scanTalkUsage(writeWell, vault)).status).toBe('ok')
      if (replaced === 'database') {
        renameSync(join(h.well, 'well.db'), join(h.well, 'before.db'))
        renameSync(join(replacementWell, 'well.db'), join(h.well, 'well.db'))
      }
      resume.open()
      await h.svc.idle()
      expect(published).toEqual(['After', 'After'])
      expect(h.watchers).toEqual([{ vault, live: true }])
    } finally {
      resume.open()
      stop()
      h.svc.close()
    }
  })

  it("overlapping switches: A paused at its await, B requested and completed, A resumed -> only B's watcher, B's usage", async () => {
    const A = fresh('vault-a')
    const B = fresh('vault-b')
    const g = gate()
    const order: string[] = []
    const h = harness({
      load: async (_w, v) => { order.push(`load ${v === A ? 'A' : 'B'}`); if (v === A) await g.wait; return usageFor(v) },
      scan: async (_w, v) => { order.push(`scan ${v === A ? 'A' : 'B'}`); return ok }
    })
    h.cfg.vault = A
    const syncA = h.svc.sync()
    await new Promise((r) => setTimeout(r, 10)) // A is now waiting inside load
    h.cfg.vault = B
    const syncB = h.svc.sync()
    g.open()
    await Promise.all([syncA, syncB])
    await h.svc.idle()
    expect(h.live()).toEqual([B])
    expect(h.watchers.some((w) => w.vault === A)).toBe(false) // the overtaken switch installed nothing
    expect([...h.svc.usage().keys()]).toEqual([B])
    expect(order).toEqual(['load A', 'load B', 'scan B', 'load B']) // B runs only once A has stood down
  })

  it('a switch requested while a scan is writing waits for it, and the overtaken scan does not write', async () => {
    const A = fresh('vault-a')
    const B = fresh('vault-b')
    const g = gate()
    const order: string[] = []
    const writes: string[] = []
    let first = true
    const h = harness({
      scan: async (_w, v, isCurrent) => {
        const name = v === A ? 'A' : 'B'
        order.push(`scan ${name} start`)
        if (first) { first = false; await g.wait }
        // the real scan asks isCurrent() immediately before its write
        if (!isCurrent()) { order.push(`scan ${name} superseded`); return { status: 'kept', reason: 'superseded' } }
        writes.push(name)
        order.push(`scan ${name} wrote`)
        return ok
      },
      load: async (_w, v) => { order.push(`load ${v === A ? 'A' : 'B'}`); return usageFor(v) }
    })
    h.cfg.vault = A
    await h.svc.sync() // load A, watch A, queue scan A
    await new Promise((r) => setTimeout(r, 10)) // scan A is now paused before its write
    h.cfg.vault = B
    const switched = h.svc.sync()
    g.open()
    await switched
    await h.svc.idle()
    expect(order).toEqual(['load A', 'scan A start', 'scan A superseded', 'load B', 'scan B start', 'scan B wrote', 'load B'])
    expect(writes).toEqual(['B'])
    expect(h.live()).toEqual([B])
    expect([...h.svc.usage().keys()]).toEqual([B])
  })

  it('requests while busy coalesce: a burst of changes costs at most one extra scan', async () => {
    const A = fresh('vault-a')
    const g = gate()
    let scans = 0
    const h = harness({ scan: async () => { scans++; if (scans === 1) await g.wait; return ok } })
    h.cfg.vault = A
    await h.svc.sync()
    const burst = [h.svc.refresh(), h.svc.refresh(), h.svc.refresh()]
    g.open()
    await Promise.all(burst)
    await h.svc.idle()
    expect(scans).toBe(2)
    expect(h.notes.filter((r) => r.ok).length).toBeGreaterThanOrEqual(2)
  })

  it('an unchanged vault is a no-op; a cleared vault drops the watcher and the usage', async () => {
    const A = fresh('vault-a')
    const h = harness()
    h.cfg.vault = A
    await h.svc.sync()
    await h.svc.sync()
    await h.svc.idle()
    expect(h.watchers.length).toBe(1)
    h.cfg.vault = null
    await h.svc.sync()
    expect(h.live()).toEqual([])
    expect(h.svc.usage().size).toBe(0)
  })

  it('a refused well.db keeps the feature off: no watcher, no load, no scan, a logged reason', async () => {
    const vault = fresh('vault')
    let touched = 0
    const h = harness({ load: async () => { touched++; return new Map() }, scan: async () => { touched++; return ok } })
    symlinkSync(join(vault, 'well.db'), join(h.well, 'well.db')) // dangling, into the vault
    h.cfg.vault = vault
    await h.svc.sync()
    await h.svc.refresh()
    await h.svc.idle()
    expect(touched).toBe(0)
    expect(h.watchers).toEqual([])
    expect(h.log.join('\n')).toMatch(/talk usage is off for this vault: well\.db is a symbolic link/)
    expect(h.notes).toContainEqual({ ok: false, reason: 'db-refused' })
    expect(existsSync(join(vault, 'well.db'))).toBe(false)
  })

  it('end to end on real files: switching vaults publishes the new vault and never writes into either', async () => {
    const fixture = join(__dirname, 'fixtures', 'talk-vault')
    const A = fresh('vault-a'); cpSync(fixture, A, { recursive: true })
    const B = fresh('vault-b'); cpSync(fixture, B, { recursive: true })
    rmSync(join(B, 'robots-talk'), { recursive: true })
    const well = fresh('well')
    const cfg = { vault: A as string | null }
    const live: string[] = []
    const svc = createTalkUsageService({
      wellRoot: () => well,
      vaultRoot: () => cfg.vault,
      watch: (v) => { live.push(v); return { close: () => { live.splice(live.indexOf(v), 1) } } },
      notify: () => undefined,
      log: () => undefined
    })
    await svc.sync()
    await svc.idle()
    expect(svc.usage().get('aaaaaaa')?.length).toBe(2)
    cfg.vault = B
    await svc.sync()
    await svc.idle()
    expect(live).toEqual([B])
    expect(svc.usage().get('aaaaaaa')?.length).toBe(1)
    expect(existsSync(join(A, 'well.db')) || existsSync(join(B, 'well.db'))).toBe(false)
    svc.close()
    expect(live).toEqual([])
  })
})

describe('vault pool recovery through Used in talks search', () => {
  const id = 'aaaaaaa'
  const filename = `img-${id}.png`
  const use = { title: 'Invented Talk', relPath: 'sample-outline.md', slide: 1 }
  const okNotice = { ok: true, reason: '' }
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

  async function fixture() {
    const well = fresh('recovery-well')
    const vault = fresh('recovery-vault')
    const pool = fresh('recovery-pool')
    symlinkSync(pool, join(vault, '_assets'))
    const outline = join(vault, use.relPath)
    writeFileSync(outline, '---\ntitle: Invented Talk\nauto_title_slide: false\n---\n\n### One\n![](assets/img-aaaaaaa.png)\n')
    await ensureWell(well)
    await run(join(well, 'well.db'),
      'INSERT INTO well_fts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, 'sample', 'png', filename, 'vault', 'talkweaver', '', '', '', '2026-11-29'])
    const focus = new EventEmitter()
    const notes = vi.fn()
    const log = vi.fn()
    let emit: (event: string, name: string) => void = () => { throw new Error('No native watch installed') }
    nativeWatch.mockImplementation((_path, _options, listener: typeof emit) => {
      emit = listener
      return Object.assign(new EventEmitter(), { close: () => undefined })
    })
    const svc = createTalkUsageService({
      wellRoot: () => well,
      vaultRoot: () => vault,
      notify: notes,
      log
    })
    const handlers = new Map<string, Parameters<AppHandle>[1]>()
    installArchiveSearch({
      appHandle: (channel, fn) => void handlers.set(channel, fn),
      archiveRoot: () => '',
      archiveAvailable: () => false,
      othersArchiveRootResolved: () => '',
      othersArchiveAvailable: () => false,
      wellRootResolved: () => well,
      detectVaultRoot: () => vault,
      cacheDir: () => well,
      swThumb: () => null,
      resolveSwUrlReal: () => null,
      pictureSearch: null,
      talkUsage: svc
    })
    await svc.sync()
    await svc.idle()
    notes.mockClear()
    read.mockClear()
    return {
      svc, notes, log, focus, well, vault, outline, poolImage: join(pool, filename),
      add: () => writeFileSync(join(pool, filename), image),
      emitRename: () => emit('rename', `_assets/${filename}`),
      emitOutlineChange: () => emit('change', use.relPath),
      search: () => handlers.get('archive:search')!({} as Electron.IpcMainInvokeEvent, '', { from: 'talks' })
    }
  }

  it('updates on an accepted rename before any timer or focus, even with an unchanged outline', async () => {
    vi.useFakeTimers()
    const f = await fixture()
    try {
      expect(await f.search()).toEqual([])
      f.add()
      f.emitRename()
      await vi.advanceTimersByTimeAsync(3999)
      expect(f.notes).not.toHaveBeenCalled()
      expect(await f.search()).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      await f.svc.idle()
      expect(f.svc.usage().get(id)).toEqual([use])
      expect(await f.search()).toMatchObject([{ representative: { usedInTalks: 1, talkUses: [use] } }])
      expect(f.notes).toHaveBeenCalledExactlyOnceWith(okNotice)
    } finally {
      f.svc.close()
      vi.useRealTimers()
    }
  })

  it('recovers silent pool additions and removals on the minute and on focus, skipping unchanged membership', async () => {
    vi.useFakeTimers()
    const f = await fixture()
    try {
      const stop = f.svc.startRecovery((check) => {
        f.focus.on('focus', check)
        return () => { f.focus.off('focus', check) }
      })
      try {
        expect(await f.search()).toEqual([])
        f.add()
        await vi.advanceTimersByTimeAsync(59_999)
        expect(await f.search()).toEqual([])
        expect(f.notes).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        await f.svc.idle()
        expect(f.svc.usage().get(id)).toEqual([use])
        expect(await f.search()).toMatchObject([{ representative: { usedInTalks: 1, talkUses: [use] } }])
        expect(f.notes).toHaveBeenCalledExactlyOnceWith(okNotice)

        read.mockClear()
        f.notes.mockClear()
        f.focus.emit('focus')
        await vi.advanceTimersByTimeAsync(60_000)
        await f.svc.idle()
        expect(read).not.toHaveBeenCalledWith(f.outline)
        expect(f.notes).not.toHaveBeenCalled()

        renameSync(f.poolImage, join(f.vault, 'offline-image.png'))
        await vi.advanceTimersByTimeAsync(60_000)
        await f.svc.idle()
        expect(f.svc.usage().get(id)).toBeUndefined()
        expect(await f.search()).toEqual([])
        expect(f.notes).toHaveBeenCalledExactlyOnceWith(okNotice)

        f.notes.mockClear()
        f.add()
        f.focus.emit('focus')
        await f.svc.idle()
        expect(f.notes).toHaveBeenCalledExactlyOnceWith(okNotice)
        expect(f.svc.usage().get(id)).toEqual([use])

        f.notes.mockClear()
        renameSync(join(f.vault, '_assets'), join(f.vault, '.previous-pool'))
        symlinkSync(join(f.vault, 'unavailable'), join(f.vault, '_assets'))
        await vi.advanceTimersByTimeAsync(60_000)
        await f.svc.idle()
        expect(f.notes).toHaveBeenCalledExactlyOnceWith({ ok: false, reason: 'read-failed' })
        expect(f.svc.usage().get(id)).toEqual([use])
        expect((await loadUsage(f.well, f.vault)).get(id)).toEqual([use])
        expect(await f.search()).toMatchObject([{ representative: { usedInTalks: 1, talkUses: [use] } }])
      } finally {
        stop()
      }
    } finally {
      f.svc.close()
      vi.useRealTimers()
    }
  })
  async function nextMinute(svc: TalkUsageService): Promise<void> {
    await vi.advanceTimersByTimeAsync(60_000)
    await svc.idle()
  }

  it('rechecks a denied outline without reading healthy files until recovery or a forced scan', async () => {
    vi.useFakeTimers()
    const f = await fixture()
    const healthy = join(f.vault, 'healthy')
    mkdirSync(healthy)
    const other = join(healthy, 'other-outline.md')
    writeFileSync(other, '# Another invented talk')
    const stop = f.svc.startRecovery(() => () => undefined)
    try {
      f.add()
      await f.svc.refresh()
      expect(f.svc.usage().get(id)).toEqual([use])
      writeFileSync(f.outline, '---\ntitle: Repaired talk\nauto_title_slide: false\n---\n\n### One\n![](assets/img-aaaaaaa.png)\n')
      read.mockImplementation((path) => {
        if (path === f.outline) throw Object.assign(new Error('Fixture denies this outline'), { code: 'EACCES' })
      })

      read.mockClear()
      await f.svc.refresh()
      expect(read).toHaveBeenCalledWith(other)
      expect(f.svc.usage().get(id)).toEqual([use])
      expect((await loadUsage(f.well, f.vault)).get(id)).toEqual([use])

      read.mockClear()
      list.mockClear()
      await nextMinute(f.svc)
      await nextMinute(f.svc)
      expect(read.mock.calls.filter(([path]) => path === f.outline)).toHaveLength(2)
      expect(read).not.toHaveBeenCalledWith(other)
      expect(list).not.toHaveBeenCalledWith(f.vault)
      expect(list).not.toHaveBeenCalledWith(healthy)
      expect(f.log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('a talk could not be read'))

      f.emitOutlineChange()
      await vi.advanceTimersByTimeAsync(4000)
      await f.svc.idle()
      expect(read).toHaveBeenCalledWith(other)
      expect(f.svc.usage().get(id)).toEqual([use])

      read.mockReset()
      await nextMinute(f.svc)
      expect(f.svc.usage().get(id)).toEqual([{ ...use, title: 'Repaired talk' }])
      expect(await f.search()).toMatchObject([{ representative: { talkUses: [{ title: 'Repaired talk' }] } }])
    } finally {
      read.mockReset()
      stop()
      f.svc.close()
      vi.useRealTimers()
    }
  })

  it('probes an unreadable folder without walking the vault again, then refreshes when it recovers', async () => {
    vi.useFakeTimers()
    const f = await fixture()
    const healthy = join(f.vault, 'healthy')
    const blocked = join(f.vault, 'blocked')
    mkdirSync(healthy)
    mkdirSync(blocked)
    chmodSync(blocked, 0o000)
    const stop = f.svc.startRecovery(() => () => undefined)
    try {
      f.add()
      list.mockClear()
      await nextMinute(f.svc)
      expect(list).toHaveBeenCalledWith(healthy)
      expect(list).toHaveBeenCalledWith(blocked)
      expect(await f.search()).toEqual([])
      expect(f.log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('a folder in the vault'))

      list.mockClear()
      await nextMinute(f.svc)
      writeFileSync(join(dirname(f.poolImage), 'img-bbbbbbb.png'), image)
      await nextMinute(f.svc)
      expect(list).not.toHaveBeenCalledWith(f.vault)
      expect(list).not.toHaveBeenCalledWith(healthy)
      expect(f.log).toHaveBeenCalledTimes(1)

      chmodSync(blocked, 0o755)
      await nextMinute(f.svc)
      expect(await f.search()).toMatchObject([{ representative: { usedInTalks: 1, talkUses: [use] } }])
    } finally {
      chmodSync(blocked, 0o755)
      stop()
      f.svc.close()
      vi.useRealTimers()
    }
  })

  it('logs a missing vault and an unreadable pool once each, and logs again on recovery', async () => {
    vi.useFakeTimers()
    const f = await fixture()
    const movedVault = f.vault + '-moved'
    const poolLink = join(f.vault, '_assets')
    const movedPool = join(f.vault, '.saved-pool')
    const stop = f.svc.startRecovery(() => () => undefined)
    try {
      renameSync(f.vault, movedVault)
      await nextMinute(f.svc)
      await nextMinute(f.svc)
      expect(f.log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('vault-unavailable'))

      renameSync(movedVault, f.vault)
      renameSync(poolLink, movedPool)
      symlinkSync(join(f.vault, 'unavailable'), poolLink)
      await nextMinute(f.svc)
      await nextMinute(f.svc)
      expect(f.log).toHaveBeenCalledTimes(2)
      expect(f.log).toHaveBeenLastCalledWith(expect.stringContaining('the image pool could not be read'))

      renameSync(poolLink, join(f.vault, '.failed-pool'))
      renameSync(movedPool, poolLink)
      await nextMinute(f.svc)
      expect(f.log).toHaveBeenCalledTimes(3)
      expect(f.log).toHaveBeenLastCalledWith(expect.stringContaining('recovered'))
      expect(f.notes).toHaveBeenLastCalledWith(okNotice)
      await nextMinute(f.svc)
      expect(f.log).toHaveBeenCalledTimes(3)
    } finally {
      stop()
      f.svc.close()
      vi.useRealTimers()
    }
  })

  const titled = (title: string): string =>
    `---\ntitle: ${title}\nauto_title_slide: false\n---\n\n### One\n![](assets/img-aaaaaaa.png)\n`

  it('probes a refused active database before walking and refreshes the same vault on recovery', async () => {
    vi.useFakeTimers()
    const f = await fixture()
    const checkOnFocus = f.svc.startRecovery((check) => {
      f.focus.on('focus', check)
      return () => { f.focus.off('focus', check) }
    })
    try {
      f.add()
      await f.svc.refresh()
      const kept = f.svc.usage()
      expect(kept.get(id)).toEqual([use])
      const db = join(f.well, 'well.db')
      const saved = join(f.well, 'saved.db')
      const target = join(f.vault, 'refused.db')
      const savedBytes = readFileSync(db)
      renameSync(db, saved)
      symlinkSync(target, db)
      writeFileSync(f.outline, titled('After database recovery'))
      // A pool change makes the first minute check discover the refusal on the old path.
      writeFileSync(join(dirname(f.poolImage), 'img-bbbbbbb.png'), image)
      f.notes.mockClear()
      read.mockClear()
      list.mockClear()
      await nextMinute(f.svc)
      await nextMinute(f.svc)
      expect(f.notes).toHaveBeenCalledExactlyOnceWith({ ok: false, reason: 'db-refused' })
      expect(f.log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('well.db is a symbolic link'))
      expect(list.mock.calls.filter(([path]) => path === f.vault)).toHaveLength(0)
      expect(read.mock.calls.filter(([path]) => path === f.outline)).toHaveLength(0)
      expect(f.svc.usage()).toBe(kept)
      expect(existsSync(target)).toBe(false)
      expect(readFileSync(saved)).toEqual(savedBytes)

      renameSync(db, join(f.well, 'parked-link'))
      renameSync(saved, db)
      f.focus.emit('focus')
      await f.svc.idle()
      expect(f.svc.usage().get(id)).toEqual([{ ...use, title: 'After database recovery' }])
      expect((await loadUsage(f.well, f.vault)).get(id)).toEqual([{ ...use, title: 'After database recovery' }])
      expect(f.log).toHaveBeenLastCalledWith('talk usage recovered')

      writeFileSync(f.outline, titled('Explicit refresh'))
      await f.svc.refresh()
      expect(f.svc.usage().get(id)).toEqual([{ ...use, title: 'Explicit refresh' }])
    } finally {
      checkOnFocus()
      f.svc.close()
      vi.useRealTimers()
    }
  })

  it('discards the result of a write overtaken by a same-path vault replacement', async () => {
    const f = await fixture()
    try {
      f.add()
      await f.svc.refresh()
      expect(f.svc.usage().get(id)).toEqual([use])
      writeFileSync(f.outline, titled('Superseded scan'))
      const publications: Array<string | undefined> = []
      f.notes.mockImplementation(() => { publications.push(f.svc.usage().get(id)?.[0]?.title) })
      usageScript.mockImplementationOnce(() => {
        // Rows for the old vault are prepared and about to reach SQLite.
        renameSync(f.vault, f.vault + '-previous')
        mkdirSync(f.vault)
        symlinkSync(dirname(f.poolImage), join(f.vault, '_assets'))
        writeFileSync(f.outline, titled('Replacement talk'))
        return undefined
      })

      await f.svc.refresh()
      await f.svc.idle()
      expect(publications).toEqual([undefined, 'Replacement talk'])
      expect((await loadUsage(f.well, f.vault)).get(id)).toEqual([{ ...use, title: 'Replacement talk' }])
    } finally {
      usageScript.mockReset()
      f.svc.close()
    }
  })

  function failUsageWrites(well: string, count: number): void {
    let attempts = 0
    usageScript.mockImplementation((file, script) => {
      if (file !== join(well, 'well.db') || ++attempts > count) return undefined
      // Fail inside the transaction after the old rows were replaced, so SQLite must roll back.
      return script.replace('\nCOMMIT;', `\nINSERT INTO injected_failure_${attempts} VALUES (1);\nCOMMIT;`)
    })
  }

  it('keeps the last SQLite snapshot across failed writes and checks the source before retrying', async () => {
    vi.useFakeTimers()
    const f = await fixture()
    const stop = f.svc.startRecovery(() => () => undefined)
    try {
      f.add()
      await f.svc.refresh()
      expect(f.svc.usage().get(id)).toEqual([use])
      writeFileSync(f.outline, titled('Draft A'))
      failUsageWrites(f.well, 2)
      await f.svc.refresh()

      read.mockClear()
      list.mockClear()
      await nextMinute(f.svc)
      expect(read).not.toHaveBeenCalledWith(f.outline)
      expect(list).not.toHaveBeenCalledWith(f.vault)
      expect(f.svc.usage().get(id)).toEqual([use])
      expect((await loadUsage(f.well, f.vault)).get(id)).toEqual([use])
      expect(f.log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('injected_failure_1'))

      writeFileSync(f.outline, titled('Draft B'))
      await nextMinute(f.svc)
      expect(read).toHaveBeenCalledWith(f.outline)
      expect(f.svc.usage().get(id)).toEqual([{ ...use, title: 'Draft B' }])
      expect((await loadUsage(f.well, f.vault)).get(id)).toEqual([{ ...use, title: 'Draft B' }])
      expect(f.log).toHaveBeenCalledTimes(2)
      expect(f.log).toHaveBeenLastCalledWith('talk usage recovered')
    } finally {
      usageScript.mockReset()
      stop()
      f.svc.close()
      vi.useRealTimers()
    }
  })

  it.each(['replace vault', 'add nested outline'] as const)(
    'rediscovers outlines before retrying a failed write when an edit can %s', async (change) => {
      vi.useFakeTimers()
      const f = await fixture()
      const nested = join(f.vault, 'nested')
      mkdirSync(nested)
      const stop = f.svc.startRecovery(() => () => undefined)
      try {
        f.add()
        await f.svc.refresh()
        failUsageWrites(f.well, 1)
        await f.svc.refresh()
        expect(f.log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('write-failed'))

        const relPath = change === 'replace vault' ? 'new-outline.md' : join('nested', 'new-outline.md')
        if (change === 'replace vault') {
          renameSync(f.vault, f.vault + '-previous')
          mkdirSync(f.vault)
          symlinkSync(dirname(f.poolImage), join(f.vault, '_assets'))
        }
        writeFileSync(join(f.vault, relPath), titled('New invented talk'))
        await nextMinute(f.svc)
        const newUse = { ...use, title: 'New invented talk', relPath }
        const expected = change === 'replace vault' ? [newUse] : [use, newUse]
        expect(f.svc.usage().get(id)).toEqual(expected)
        expect((await loadUsage(f.well, f.vault)).get(id)).toEqual(expected)
      } finally {
        usageScript.mockReset()
        stop()
        f.svc.close()
        vi.useRealTimers()
      }
    }
  )
})
