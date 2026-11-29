import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { rank, SEARCH_KINDS, type Scored } from '../picture-search/engine'
import { finderAllows, FINDER_RANK_LIMIT, type FinderRankingScope } from './ranking-scope'
import { RelatedSnapshot } from './related-snapshot'

export type RelatedRequest = FinderRankingScope & { imageId: string }
export type RelatedReply = { hits: Scored[] | null } | { failed: true }

if (parentPort) {
  const port = parentPort
  // The picture service has already opened and initialised this index as its sole writer.
  const db = new DatabaseSync(workerData as string, { readOnly: true })
  db.exec('PRAGMA busy_timeout=500')
  const snapshot = new RelatedSnapshot(db)

  port.on('message', (request: RelatedRequest) => {
    let reply: RelatedReply
    try {
      const { seed, vectors } = snapshot.read(request.imageId)
      reply = {
        hits: seed ? rank(seed.vector, vectors, FINDER_RANK_LIMIT, request.imageId,
          SEARCH_KINDS, finderAllows(request)) : null
      }
    } catch {
      reply = { failed: true }
    }
    port.postMessage(reply)
  })
}
