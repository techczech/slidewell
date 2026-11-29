import { EventEmitter, once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { expect, test, vi } from 'vitest'
import { createRelatedRanker } from '../src/main/air-finder/related-client'
import { fixtureService } from './support/finder-service'
// @ts-expect-error Existing E2E fixture uses plain JavaScript.
import { OTHER_SLIDE, SHOWN_SLIDE, SHOWN_WELL } from '../e2e/support/finder-fixture.mjs'

const workers = vi.hoisted(() => ({ starts: 0 }))

vi.mock('node:worker_threads', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:worker_threads')>()
  return {
    ...real,
    Worker: class extends real.Worker {
      constructor(entry: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        // The Related worker receives an index filename; the catalogue receives a scope object.
        const related = typeof options?.workerData === 'string'
        if (related && ++workers.starts === 1) return stalled as unknown as import('node:worker_threads').Worker
        super(entry, options)
        if (related) {
          const post = this.postMessage.bind(this)
          this.postMessage = (message) => {
            // A delayed response arrives while the replacement has a pending request.
            stalled.emit('message', { hits: [] })
            post(message)
          }
        }
      }
    }
  }
})

class StalledWorker extends EventEmitter {
  postMessage() { this.emit('dispatched') }
  terminate = vi.fn(async () => 1)
}

const stalled = new StalledWorker()

test('a silent Related worker refuses within the deadline and the next request gets a new worker', async () => {
  let indexFile: string
  const host = await fixtureService(undefined, (file) => {
    indexFile = file
    const related = createRelatedRanker(file)
    return {
      ready: () => true,
      query: (input, scope) => 'imageId' in input ? related.query(input.imageId, scope) : Promise.resolve([]),
      close: related.close
    }
  })
  try {
    const wordsPath = '/api/search?mode=words&q=lantern'
    const { items } = await (await host.request(wordsPath)).json()
    const relatedPath = '/api/related/' + items[0].ref
    const dispatched = once(stalled, 'dispatched')
    const blocked = host.request(relatedPath, { signal: AbortSignal.timeout(7_000) })
    await Promise.race([
      dispatched,
      blocked.then(() => { throw new Error('Related responded before the silent worker was dispatched') })
    ])
    expect((await host.request(wordsPath)).status).toBe(200)
    expect(stalled.terminate).not.toHaveBeenCalled()
    expect((await host.request(relatedPath)).status).toBe(503)

    const refusal = await blocked
    expect(refusal.status).toBe(503)
    expect(await refusal.json()).toEqual({ error: 'Library or index unavailable on the host. Try again.' })
    expect(stalled.terminate).toHaveBeenCalledTimes(1)
    expect(workers.starts).toBe(1)

    const recovered = await host.request(relatedPath)
    expect(recovered.status).toBe(200)
    expect((await recovered.json()).items.map((item: { itemId: string }) => item.itemId))
      .toEqual([OTHER_SLIDE, `well:${SHOWN_WELL}`])
    expect(workers.starts).toBe(2)

    const db = new DatabaseSync(indexFile!)
    try {
      db.prepare('DELETE FROM vectors WHERE id = ?').run(SHOWN_SLIDE)
    } finally {
      db.close()
    }
    const unindexed = await host.request(relatedPath)
    expect(unindexed.status).toBe(404)
    expect(await unindexed.json()).toEqual({ error: 'This item has no picture index entry yet' })
    expect(workers.starts).toBe(2)
    expect((await host.request(wordsPath)).status).toBe(200)
  } finally {
    await host.close()
  }
}, 15_000)
