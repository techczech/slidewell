import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'

// The model counts as downloaded and verified; nothing else about the model store is faked.
vi.mock('../src/main/picture-search/model-store', async (orig) => ({ ...(await orig<object>()), modelState: () => 'ready' }))
vi.mock('electron', () => ({ ipcMain: { handle: () => undefined } }))

const { PictureSearchService } = await import('../src/main/picture-search/service')
const { startPictureQueryServer } = await import('../src/main/picture-search/query-socket')
const { VectorStore, STORE_FILE, slideId, wellImageId } = await import('../src/main/picture-search/vector-store')
const { normalise } = await import('../src/main/picture-search/engine')

const v = (...xs: number[]): Float32Array => normalise(Float32Array.from(xs))

function ask(path: string, text: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const s = connect({ path })
    let reply = ''
    s.on('connect', () => s.write(JSON.stringify({ v: 1, op: 'picture-query', text, limit: 10 }) + '\n'))
    s.on('data', (d) => (reply += d))
    s.on('close', () => resolve(JSON.parse(reply)))
    s.on('error', reject)
  })
}

/** Every file in the folder with its size, mtime and content hash. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const f of readdirSync(dir)) {
    if (f.endsWith('.sock')) continue
    const p = join(dir, f)
    const st = statSync(p)
    if (st.isFile()) out[f] = `${st.size} ${st.mtimeMs} ${createHash('sha256').update(readFileSync(p)).digest('hex')}`
  }
  return out
}

let base: string
let wellRoot: string
let ud: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'swqs-')))
  wellRoot = join(base, 'well')
  ud = join(base, 'ud')
  mkdirSync(wellRoot)
  mkdirSync(ud)
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

function service(overrides: Partial<ConstructorParameters<typeof PictureSearchService>[0]> = {}) {
  return new PictureSearchService({
    modelsRoot: join(base, 'models'),
    wellRoot: () => wellRoot,
    archiveRoot: () => null,
    vaultRoot: () => null,
    settings: () => ({ paused: true }),
    saveSettings: () => undefined,
    fetch: (() => Promise.reject(new Error('no network in tests'))) as never,
    makeEmbedder: () => ({ embedText: async () => v(1, 0, 0, 0), embedImage: async () => v(0, 1, 0, 0) }),
    broadcast: () => undefined,
    ...overrides
  })
}

describe('picture query endpoint over the real service: no store writes on account of a socket query', () => {
  it('an existing index the service has not opened is not touched by a query; the app opens it first', async () => {
    // an index written earlier (different metadata, so any meta upsert would change the file)
    const earlier = new VectorStore(join(wellRoot, STORE_FILE), { model: 'earlier' })
    earlier.put({ id: wellImageId('abc1234'), kind: 'well-image', path: '/x/robot.png', size: 1, mtimeMs: 1, wellId: 'abc1234' }, v(1, 0, 0, 0))
    earlier.close()
    const before = snapshot(wellRoot)

    const svc = service()
    const res = await startPictureQueryServer({ socketPath: join(ud, 'picture-query.sock'), engine: svc.queryEndpoint() })
    if (!res.ok) throw new Error(res.reason)
    expect(await ask(res.server.socketPath, 'robots')).toEqual({ v: 1, ok: false, reason: 'model-not-ready' })
    await expect(svc.queryEndpoint().query('robots', 5)).rejects.toThrow()
    expect(snapshot(wellRoot)).toEqual(before)

    // under the app's own authority (launch), the index is opened and initialised; then queries answer
    svc.prepareForQueries()
    expect(await ask(res.server.socketPath, 'robots')).toEqual({ v: 1, ok: true, hits: [{ id: 'well:abc1234', score: expect.closeTo(1, 5) }] })
    await res.server.close()
    svc.dispose()
  })

  it('a corrupt index: preparation reports failure without throwing, the endpoint answers model-not-ready', async () => {
    writeFileSync(join(wellRoot, STORE_FILE), 'this is not a SQLite database '.repeat(200))
    const svc = service()
    let prep: ReturnType<typeof svc.prepareForQueries> | undefined
    expect(() => (prep = svc.prepareForQueries())).not.toThrow()
    expect(prep).toEqual({ ok: false, reason: expect.stringMatching(/^picture-search\.db could not be opened/) })
    expect((prep as { reason: string }).reason).not.toContain(base) // no user paths in the logged reason
    const res = await startPictureQueryServer({ socketPath: join(ud, 'picture-query.sock'), engine: svc.queryEndpoint() })
    if (!res.ok) throw new Error(res.reason)
    expect(await ask(res.server.socketPath, 'robots')).toEqual({ v: 1, ok: false, reason: 'model-not-ready' })
    await res.server.close()
    svc.dispose()
  })

  it('an injected throwing open (unwritable folder): reported, not thrown; the caller carries on', () => {
    const svc = service()
    writeFileSync(join(wellRoot, STORE_FILE), '')
    ;(svc as unknown as { openStore: () => never }).openStore = () => {
      throw Object.assign(new Error(`EACCES: permission denied, open '${wellRoot}/picture-search.db'`), { code: 'EACCES' })
    }
    const prep = svc.prepareForQueries()
    expect(prep).toEqual({ ok: false, reason: 'picture-search.db could not be opened (EACCES)' })
    expect(svc.queryEndpoint().ready()).toBe(false)
    svc.dispose()
  })

  it('no index on disk: the endpoint stays unavailable and prepareForQueries creates nothing', async () => {
    const svc = service()
    svc.prepareForQueries()
    expect(svc.queryEndpoint().ready()).toBe(false)
    expect(readdirSync(wellRoot)).toEqual([])
    svc.dispose()
  })
})

it('reports a refused picker refresh, discards the old query, and binds the saved archive on Resume', async () => {
  const oldRoot = join(base, 'previous-archive')
  const newRoot = join(base, 'saved-archive')
  mkdirSync(oldRoot)
  mkdirSync(newRoot)
  let configuredRoot = oldRoot
  const file = join(wellRoot, STORE_FILE)
  const seed = new VectorStore(file)
  const oldSlide = slideId('previous', 1)
  seed.useArchiveRoot(oldRoot)
  seed.put({ id: oldSlide, kind: 'slide', path: join(oldRoot, 'slide.webp'), size: 1, mtimeMs: 1, root: oldRoot }, v(1, 0))
  seed.close()

  const db = new DatabaseSync(file)
  const root = () => db.prepare("SELECT value FROM meta WHERE key = 'slide_archive_root'").get()?.value
  const broadcast = vi.fn()
  let finishQuery!: (vec: Float32Array) => void
  const embedText = vi.fn(async () => v(1, 0))
    .mockImplementationOnce(() => new Promise((resolve) => { finishQuery = resolve }))
  const svc = service({
    archiveRoot: () => configuredRoot,
    settings: () => ({ includeWell: false }),
    broadcast,
    makeEmbedder: () => ({ embedText, embedImage: async () => { throw new Error('no image embedding expected') } })
  })
  try {
    expect(svc.prepareForQueries()).toEqual({ ok: true })
    const pendingQuery = svc.pictureQuery({ text: 'previous' })
    expect(embedText).toHaveBeenCalledOnce()
    db.exec(`CREATE TRIGGER refuse_picker_root BEFORE UPDATE ON meta WHEN NEW.key = 'slide_archive_root'
      BEGIN SELECT RAISE(ROLLBACK, 'generated picker bind refusal'); END`)
    configuredRoot = newRoot
    svc.refreshArchiveChoice()
    expect(root()).toBe(oldRoot)
    expect(broadcast).toHaveBeenLastCalledWith(expect.objectContaining({
      index: expect.objectContaining({ phase: 'error', error: 'generated picker bind refusal' })
    }))
    const rejected = expect(pendingQuery).rejects.toThrow('The archive folder changed')
    finishQuery(v(1, 0))
    await rejected
    await expect(svc.pictureQuery({ text: 'previous' })).rejects.toThrow('generated picker bind refusal')
    expect(embedText).toHaveBeenCalledOnce()

    db.exec('DROP TRIGGER refuse_picker_root')
    svc.resume()
    await vi.waitFor(() => expect(svc.status().index.phase).toBe('done'))
    await setImmediate() // the indexer's completion handlers release the pass
    expect(root()).toBe(newRoot)
    await expect(svc.pictureQuery({ text: 'previous' })).resolves.toEqual([])
  } finally {
    svc.dispose()
    db.close()
  }
})
