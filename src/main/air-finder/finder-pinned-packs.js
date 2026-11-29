import { offlineTransaction, result } from './finder-offline-db.js'
import { checkedSource } from './finder-preview-catalogue.js'
import { downloadRendition } from './finder-rendition-download.js'

const encoder = new TextEncoder()
const keyFor = (libraryId, operationId) => JSON.stringify([libraryId, operationId])

export function packSource(item, libraryId, operationId, budget) {
  const source = checkedSource(item, libraryId)
  if (!source || typeof operationId !== 'string' || !operationId || operationId.length > 128 ||
      !Number.isSafeInteger(budget) || budget <= 0) {
    throw new Error('A selected result, operation ID and explicit pin budget are required.')
  }
  return source
}

export function sameSource(a, b) {
  return a.libraryId === b.libraryId && a.corpusId === b.corpusId &&
    a.itemId === b.itemId && a.sourceRevision === b.sourceRevision
}

function packMetadata(item, operationId, sha256, cachedAt) {
  return { key: keyFor(item.libraryId, operationId), operationId, item, sha256, cachedAt }
}

export function packBytes(item, operationId, sha256, size, cachedAt) {
  return encoder.encode(JSON.stringify(packMetadata(item, operationId, sha256, cachedAt))).byteLength + size
}

export async function writePack(packs, settings, operationId, item, verified, budget, releaseBytes = 0) {
  const key = keyFor(item.libraryId, operationId)
  const existing = await result(packs.get(key))
  if (existing) {
    if (!sameSource(existing.item, item) || existing.sha256 !== verified.sha256) {
      throw new Error('The operation already pins a different source.')
    }
    return existing
  }
  const cachedAt = Date.now()
  const metadata = packMetadata(item, operationId, verified.sha256, cachedAt)
  const bytes = packBytes(item, operationId, verified.sha256, verified.rendition.size, cachedAt)
  const used = (await result(settings.get('pinBytes'))) ?? 0
  const reserved = (await result(settings.get('pendingPinBytes'))) ?? 0
  if (used + reserved - releaseBytes + bytes > budget) throw new Error('The pin budget would be exceeded.')
  const pack = { ...metadata, bytes, rendition: verified.rendition }
  await result(packs.add(pack))
  await result(settings.put(used + bytes, 'pinBytes'))
  return pack
}

export function readPack(libraryId, operationId) {
  return offlineTransaction(['packs'], 'readonly', (packs) => result(packs.get(keyFor(libraryId, operationId))))
}

// The caller must supply the chosen result and its storage budget. Search never calls this.
export async function pinPack({ libraryId, item, operationId, budget, signal, request }) {
  const source = packSource(item, libraryId, operationId, budget)
  const verified = await downloadRendition(item, signal, request, budget)
  signal?.throwIfAborted()
  return offlineTransaction(['packs', 'settings'], 'readwrite', (packs, settings) => {
    signal?.throwIfAborted()
    return writePack(packs, settings, operationId, source, verified, budget)
  })
}
