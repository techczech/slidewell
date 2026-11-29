import { offlineTransaction, result } from './finder-offline-db.js'
import { checkedSource } from './finder-preview-catalogue.js'
import { packBytes, packSource, sameSource, writePack } from './finder-pinned-packs.js'
import { RenditionResponseError, requestRendition, verifyDownload } from './finder-rendition-download.js'

const keyFor = (libraryId, operationId) => JSON.stringify([libraryId, operationId])
const identity = ({ corpusId, itemId }) => JSON.stringify([corpusId, itemId])
const isPending = (operation) => ['waiting', 'transferring', 'verified'].includes(operation?.state)
const checkpointSize = 1024 * 1024

export function queuePack({ libraryId, item, operationId, budget }) {
  const source = packSource(item, libraryId, operationId, budget)
  return offlineTransaction(['operations'], 'readwrite', async (operations) => {
    const key = keyFor(libraryId, operationId)
    const previous = await result(operations.get(key))
    if (previous) {
      if (!sameSource(previous.item, source) || previous.budget !== budget) {
        throw new Error('This operation already has a different selection or budget.')
      }
      return previous
    }
    const operation = { key, operationId, item: source, budget, createdAt: Date.now(), state: 'waiting' }
    await result(operations.add(operation))
    return operation
  })
}

export function readPackRequest(libraryId, operationId) {
  return offlineTransaction(['operations'], 'readonly', (operations) =>
    result(operations.get(keyFor(libraryId, operationId))))
}

async function putRequest(operations, settings, current, next) {
  const delta = (next.reservedBytes ?? 0) - (current.reservedBytes ?? 0)
  if (delta) {
    const reserved = (await result(settings.get('pendingPinBytes'))) ?? 0
    const used = (await result(settings.get('pinBytes'))) ?? 0
    if (delta > 0 && reserved + used + delta > next.budget) throw new Error('The pin budget would be exceeded.')
    await result(settings.put(reserved + delta, 'pendingPinBytes'))
  }
  await result(operations.put(next))
  return next
}

function changeRequest(key, change) {
  return offlineTransaction(['operations', 'settings'], 'readwrite', async (operations, settings) => {
    const current = await result(operations.get(key))
    if (!isPending(current)) return current
    return putRequest(operations, settings, current, change(current))
  })
}

function finish(current, state, reason) {
  const { partial, manifest, reservedBytes, verifiedAt, ...identity } = current
  return { ...identity, state, reason }
}

export function cancelPack(libraryId, operationId) {
  return changeRequest(keyFor(libraryId, operationId), (current) => finish(current, 'failed', 'cancelled'))
}

class SourceConflict extends Error {}

function interrupted(error) {
  return error instanceof TypeError || error?.name === 'AbortError' ||
    (error instanceof RenditionResponseError && [410, 429, 503].includes(error.status))
}

async function streamRendition(operation, download, signal) {
  // The existing GET serves whole responses. Compare the saved prefix during replay
  // and append only the suffix, without needing a new library endpoint.
  const prefix = new Uint8Array(await (operation.partial ?? new Blob()).arrayBuffer())
  const reader = download.body.getReader()
  let offset = 0
  let saved = operation.partial ?? new Blob([], { type: download.type })
  let chunks = []
  let pendingBytes = 0

  async function checkpoint() {
    if (!pendingBytes) return
    const partial = new Blob([saved, ...chunks], { type: download.type })
    const next = await changeRequest(operation.key, (current) => ({ ...current, partial }))
    if (!isPending(next)) throw new DOMException('Pack cancelled', 'AbortError')
    saved = partial
    chunks = []
    pendingBytes = 0
  }

  try {
    for (;;) {
      signal?.throwIfAborted()
      const { value, done } = await reader.read()
      if (done) break
      const overlap = Math.min(value.length, Math.max(0, prefix.length - offset))
      for (let i = 0; i < overlap; i++) {
        if (value[i] !== prefix[offset + i]) throw new SourceConflict('The resumed rendition differs from the saved bytes.')
      }
      offset += value.length
      if (offset > download.size) throw new Error('The rendition exceeded its expected size.')
      if (overlap < value.length) {
        chunks.push(value.subarray(overlap))
        pendingBytes += value.length - overlap
      }
      if (pendingBytes >= checkpointSize) await checkpoint()
    }
    if (offset < download.size) throw new TypeError('The rendition transfer ended early.')
    await checkpoint()
    return saved
  } catch (error) {
    if (interrupted(error)) await checkpoint()
    throw error
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function complete(operation, source, verified) {
  return offlineTransaction(['operations', 'packs', 'settings'], 'readwrite', async (operations, packs, settings) => {
    const current = await result(operations.get(operation.key))
    if (current?.state !== 'verified') return current
    await writePack(packs, settings, operation.operationId, source, verified, operation.budget, current.reservedBytes)
    return putRequest(operations, settings, current, finish(current, 'complete'))
  })
}

async function resume(operation, { reauthorise, signal, request }) {
  let download
  try {
    signal?.throwIfAborted()
    const authorised = await reauthorise(operation.item, signal)
    signal?.throwIfAborted()
    if (!authorised) return operation
    const { library, item } = authorised
    const source = checkedSource(item, library.libraryId)
    if (library.protocol !== 1 || library.words !== true || !source || !sameSource(source, operation.item)) {
      throw new SourceConflict('The source changed or is no longer available.')
    }

    const { key, operationId } = operation
    if (operation.state === 'verified') {
      const { expected, size } = operation.manifest
      return await complete(operation, source, await verifyDownload(operation.partial, expected, size, signal))
    }

    download = await requestRendition(item, signal, request)
    const { expected, size, type } = download
    const { manifest } = operation
    if (manifest && (manifest.expected !== expected || manifest.size !== size || manifest.type !== type)) {
      throw new SourceConflict('The resumed rendition differs from the expected rendition.')
    }
    const reservedBytes = packBytes(source, operationId, expected, size, Date.now())
    const transferring = await changeRequest(key, (current) => ({
      ...current, state: 'transferring', manifest: { expected, size, type }, reservedBytes
    }))
    if (!isPending(transferring)) return transferring
    const blob = await streamRendition(transferring, download, signal)
    const verified = await verifyDownload(blob, expected, size, signal)
    const ready = await changeRequest(key, (current) => ({ ...current, state: 'verified', partial: blob }))
    if (ready?.state !== 'verified') return ready
    return await complete(ready, source, verified)
  } catch (error) {
    if (interrupted(error)) return readPackRequest(operation.item.libraryId, operation.operationId)
    const refused = error instanceof SourceConflict ||
      (error instanceof RenditionResponseError && [403, 404].includes(error.status))
    return changeRequest(operation.key, (current) => finish(current, refused ? 'conflict' : 'failed', error.message))
  } finally {
    if (download && !download.body.locked) await download.body.cancel().catch(() => {})
  }
}

export function resumePack(libraryId, operationId, options) {
  // Browser-wide locks are released on page exit. A second tab must read the durable
  // state after taking the lock before it can issue another transfer.
  return navigator.locks.request('slidewell-pack:' + keyFor(libraryId, operationId), async () => {
    const operation = await readPackRequest(libraryId, operationId)
    return isPending(operation) ? resume(operation, options) : operation
  })
}

export async function resumeMatchingPacks(library, items) {
  const current = new Map(items.map((item) => [identity(item), item]))
  const operations = await offlineTransaction(['operations'], 'readonly', (store) =>
    result(store.index('library').getAll(library.libraryId)))
  for (const operation of operations) {
    const item = current.get(identity(operation.item))
    if (!item || !isPending(operation)) continue
    await resumePack(library.libraryId, operation.operationId, { reauthorise: async () => ({ library, item }) })
  }
}
