import { offlineTransaction, result } from './finder-offline-db.js'

export const PREVIEW_BUDGET = 256 * 1024 * 1024
const encoder = new TextEncoder()
const names = ['previews', 'settings']

const keyFor = (item) => JSON.stringify([item.libraryId, item.corpusId, item.itemId])
const validText = (value) => typeof value === 'string' && value.length > 0

export function checkedSource(item, libraryId) {
  const { corpusId, itemId, sourceRevision, indexGeneration, title, snippet, source } = item ?? {}
  if (!validText(libraryId) || item?.libraryId !== libraryId || !['slides', 'well'].includes(corpusId) ||
      ![itemId, sourceRevision, indexGeneration, title, source].every(validText) || typeof snippet !== 'string') return
  return { libraryId, corpusId, itemId, sourceRevision, indexGeneration, title, snippet, source }
}

function charge(row) {
  const { preview, bytes, ...metadata } = row
  return encoder.encode(JSON.stringify(metadata)).byteLength + (preview?.size ?? 0)
}

function olderFirst(a, b) {
  return a.used - b.used || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
}

export function previewCatalogue({ budget = PREVIEW_BUDGET } = {}) {
  async function write(change) {
    const estimate = await navigator.storage?.estimate?.().catch(() => undefined)
    // The estimate is origin-wide. Use only the remaining headroom after accounting for our existing payload.
    await offlineTransaction(names, 'readwrite', async (entries, settings) => {
      let total = (await result(settings.get('previewBytes'))) ?? 0
      const headroom = estimate?.quota === undefined || estimate.usage === undefined
        ? budget : Math.max(0, estimate.quota - estimate.usage + total)
      const limit = Math.min(PREVIEW_BUDGET, budget, headroom)
      async function put(row, previous) {
        row.bytes = charge(row)
        if (row.bytes > limit) return
        total += row.bytes - (previous?.bytes ?? 0)
        await result(entries.put(row))
      }
      await change(entries, put)
      if (total > limit) {
        const rows = (await result(entries.getAll())).sort(olderFirst)
        for (const row of rows) {
          await result(entries.delete(row.key))
          total -= row.bytes
          if (total <= limit) break
        }
      }
      await result(settings.put(total, 'previewBytes'))
    })
  }

  return {
    async remember(library, items, cachedAt = Date.now()) {
      await write(async (entries, put) => {
        for (const item of items) {
          const source = checkedSource(item, library.libraryId)
          if (!source) continue
          const key = keyFor(source)
          const previous = await result(entries.get(key))
          if (previous && previous.cachedAt > cachedAt) continue
          const same = previous?.item.sourceRevision === source.sourceRevision &&
            previous.item.indexGeneration === source.indexGeneration
          await put({ key, item: source, cachedAt, used: cachedAt, preview: same ? previous.preview : undefined }, previous)
        }
      })
    },

    async preview(item, signal, keep = true) {
      const path = '/api/preview/' + item.ref
      const response = await fetch(path, { signal, redirect: 'error' })
      if (!response.ok || response.url !== new URL(path, location.origin).href ||
          response.headers.get('Content-Type') !== 'image/webp') return
      const preview = await response.blob()
      signal?.throwIfAborted()
      if (!keep) return preview
      await write(async (entries, put) => {
        signal?.throwIfAborted()
        const previous = await result(entries.get(keyFor(item)))
        if (previous?.item.sourceRevision === item.sourceRevision &&
            previous.item.indexGeneration === item.indexGeneration) {
          await put({ ...previous, preview, used: Date.now() }, previous)
        }
      }).catch(() => {}) // A full/disabled local store must not block the live preview.
      return preview
    },

    list(libraryId) {
      return offlineTransaction(['previews'], 'readonly', (entries) => result(entries.index('library').getAll(libraryId)))
    }
  }
}
