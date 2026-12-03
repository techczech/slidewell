/**
 * Keeps "which talks use which picture" pointed at the current vault. Every vault switch and every
 * scan runs through ONE serial queue, so a switch never overlaps a scan or another switch: a switch
 * requested while a scan writes waits for that write, and a switch that was overtaken by a newer
 * vault (it notices after its await) installs nothing and hands over to a fresh switch.
 *
 * Small interface: `sync()` points the feature at whatever vault and well are configured now (a
 * no-op when unchanged), `refresh()` rescans the current vault, `usage()` is the published map.
 * The watcher and the I/O are injected so the ordering can be tested without Electron.
 *
 * When the containment check refuses well.db (`checkWellDb`), the feature stays off for that vault:
 * no watcher, no scan, no table touched, and the reason is logged.
 */
import {
  checkWellDb, isVaultChangeRelevant, loadUsage, resolveVault, sameVault, sameWellDb, scanTalkUsage,
  type CheckedVault, type PoolCheckState, type ScanOutcome, type UsageMap
} from './talk-usage'
import { createSourceWatcher } from './source-watcher'

export interface UsageWatch { close(): void }

export interface TalkUsageDeps {
  wellRoot: () => string
  vaultRoot: () => string | null
  /** Watch a vault; `onChange` requests a rescan (the watcher does its own debouncing). */
  watch?: (vault: string, onChange: () => void) => UsageWatch
  /** Told when the published usage may have changed, and why not when it did not. */
  notify: (r: { ok: boolean; reason: string }) => void
  mayStart?: () => boolean
  log?: (message: string) => void
  scan?: (wellRoot: string, vaultRoot: string, isCurrent: () => boolean, knownPool?: PoolCheckState) => Promise<ScanOutcome>
  load?: (wellRoot: string, vaultRoot: string) => Promise<UsageMap>
}

export interface TalkUsageService {
  usage(): UsageMap
  /** Point at the configured vault: tear the old watcher down, load its snapshot, watch, rescan. */
  sync(): Promise<void>
  /** Rescan the current vault (coalesced with a rescan already waiting). */
  refresh(): Promise<void>
  /** Check for a waiting vault or changes in pool membership on the minute and on focus. */
  startRecovery(onFocus: (check: () => void) => () => void): () => void
  /** Resolves once the queue is empty. */
  idle(): Promise<void>
  busy(): boolean
  close(): void
}

type Kind = 'sync' | 'scan' | 'check-pool'
interface Task { kind: Kind; promise: Promise<void>; resolve: () => void }
interface Active {
  key: string
  well: string
  vault: string
  binding: CheckedVault
  watch: UsageWatch
  poolState?: PoolCheckState
  failure?: string
}

function watchVault(vault: string, onChange: () => void): UsageWatch {
  const watcher = createSourceWatcher(() => onChange(), 4000, 30000)
  watcher.setSources([{ path: vault, recursive: true, accept: isVaultChangeRelevant }])
  return watcher
}

function vaultReplaced(active: Active): boolean {
  const current = resolveVault(active.vault)
  return current !== null && !sameVault(current, active.binding)
}

export function createTalkUsageService(deps: TalkUsageDeps): TalkUsageService {
  const scan = deps.scan ?? scanTalkUsage
  const load = deps.load ?? loadUsage
  const log = deps.log ?? ((m: string) => console.warn(m))
  let usage: UsageMap = new Map()
  let active: Active | null = null
  let waitingForVault: string | null = null
  let closed = false
  const pending: Task[] = []
  // `running` is set and cleared synchronously inside the pump, so a request made from a finished
  // task's continuation always either joins the running pump or starts a new one
  let running = false
  let drained: Promise<void> = Promise.resolve()

  // A queued full scan also covers a pool check. A pool check must never absorb a forced scan.
  const enqueue = (kind: Kind): Promise<void> => {
    if (closed || deps.mayStart?.() === false) return Promise.resolve()
    const waiting = pending.find((t) => t.kind === kind || (t.kind !== 'sync' && kind !== 'sync'))
    if (waiting) {
      if (kind === 'scan') waiting.kind = 'scan'
      return waiting.promise
    }
    let resolve: () => void = () => undefined
    const promise = new Promise<void>((r) => { resolve = r })
    pending.push({ kind, promise, resolve })
    if (!running) { running = true; drained = pump() }
    return promise
  }
  const pump = async (): Promise<void> => {
    try {
      while (pending.length) {
        const t = pending.shift()!
        try { await (t.kind === 'sync' ? doSync() : doScan(t.kind === 'check-pool')) } catch (e) { log(`talk usage: ${e instanceof Error ? e.message : String(e)}`) }
        t.resolve()
      }
    } finally {
      running = false
    }
  }

  const keyOf = (well: string, vault: string | null): string => (vault ? `${well}\n${vault}` : '')

  async function doSync(recovering = false): Promise<void> {
    if (closed) return
    const well = deps.wellRoot()
    const vault = deps.vaultRoot()
    const key = keyOf(well, vault)
    const wasWaiting = waitingForVault === key
    if (recovering && !wasWaiting) return
    if (active?.key === key && !vaultReplaced(active)) return
    waitingForVault = null
    active?.watch.close()
    active = null
    usage = new Map()
    if (!vault) { deps.notify({ ok: true, reason: '' }); return }
    const db = checkWellDb(well, vault)
    if (!db.ok) {
      if (db.vaultUnavailable) {
        waitingForVault = key
        if (!wasWaiting) {
          log(`talk usage is waiting for its vault: ${db.reason}`)
          deps.notify({ ok: false, reason: 'vault-unavailable' })
        }
        return
      }
      log(`talk usage is off for this vault: ${db.reason}`)
      deps.notify({ ok: false, reason: 'db-refused' })
      return
    }
    let loaded: UsageMap
    try { loaded = await load(well, vault) } catch { loaded = new Map() }
    // overtaken while loading: install nothing, publish nothing; a fresh switch reads the new config
    if (closed || keyOf(deps.wellRoot(), deps.vaultRoot()) !== key) { void enqueue('sync'); return }
    // A mount or database can be replaced at the same path while SQLite is reading.
    if (!sameWellDb(checkWellDb(well, vault), db)) {
      void enqueue('sync')
      return
    }
    usage = loaded
    let live = true
    const inner = (deps.watch ?? watchVault)(vault, () => { if (live) void enqueue('scan') })
    const binding = { vault: db.vault, vaultIdentity: db.vaultIdentity }
    active = { key, well, vault, binding, watch: { close: () => { live = false; inner.close() } } }
    deps.notify({ ok: true, reason: '' })
    void enqueue('scan')
  }

  async function doScan(checkPool: boolean): Promise<void> {
    const a = active
    if (closed) return
    if (!a) {
      if (waitingForVault !== null) await doSync(true)
      return
    }
    const isConfigured = (): boolean => !closed && active === a && keyOf(deps.wellRoot(), deps.vaultRoot()) === a.key
    const isCurrent = (): boolean => isConfigured() && sameVault(resolveVault(a.vault), a.binding)
    if (!isConfigured()) return
    if (vaultReplaced(a)) { await doSync(); return }
    const outcome = await scan(a.well, a.vault, isCurrent, checkPool ? a.poolState : undefined)
    if (!isConfigured()) return
    if (vaultReplaced(a)) { await doSync(); return }
    if (outcome.status === 'unchanged') return
    if (outcome.status === 'ok') {
      const db = checkWellDb(a.well, a.vault)
      if (!db.ok || !sameVault(db, a.binding)) return
      let loaded: UsageMap | null = null
      try { loaded = await load(a.well, a.vault) } catch { /* keep what is published */ }
      if (!isConfigured()) return
      if (vaultReplaced(a)) { await doSync(); return }
      if (!sameWellDb(checkWellDb(a.well, a.vault), db)) return
      if (loaded) {
        usage = loaded
        a.poolState = { ...a.binding, poolKey: outcome.poolKey }
        if (a.failure) log('talk usage recovered')
        a.failure = undefined
      }
    } else if (outcome.reason === 'superseded') {
      return
    } else {
      // A missing vault or unavailable pool clears retry state, so its return forces a new scan.
      a.poolState = outcome.poolState
      const failure = `${outcome.reason}${outcome.detail ? ` (${outcome.detail})` : ''}`
      // SQLite diagnostics can vary across retries of the same failure.
      const failureKey = outcome.reason === 'write-failed' ? outcome.reason : failure
      if (failureKey !== a.failure) {
        a.failure = failureKey
        log(`talk usage kept as it was: ${failure}`)
      } else if (checkPool) {
        return
      }
    }
    deps.notify({ ok: outcome.status === 'ok', reason: outcome.status === 'ok' ? '' : outcome.reason })
  }

  return {
    usage: () => usage,
    sync: () => enqueue('sync'),
    refresh: () => enqueue('scan'),
    startRecovery: (onFocus) => {
      const check = () => { void enqueue('check-pool') }
      const timer = setInterval(check, 60_000)
      const unsubscribe = onFocus(check)
      return () => { clearInterval(timer); unsubscribe() }
    },
    idle: async () => { while (running) await drained },
    busy: () => running,
    close: () => {
      closed = true
      active?.watch.close()
      active = null
      for (const t of pending.splice(0)) t.resolve()
    }
  }
}
