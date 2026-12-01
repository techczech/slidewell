import { offlineTransaction, result } from './finder-offline-db.js'
import { checkedSource } from './finder-preview-catalogue.js'

const WRONG_LIBRARY = 'A different library or finder version answered. Check your connection.'
const tokenise = (text) => text.normalize('NFC').toLocaleLowerCase('en-GB').match(/[\p{L}\p{N}\p{M}]+/gu) ?? []
const itemKey = (item) => JSON.stringify([item.corpusId, item.itemId, item.sourceRevision])

function validSnapshot(row, libraryId) {
  return checkedSource(row?.item, libraryId) && Number.isSafeInteger(row.cachedAt) &&
    Number.isFinite(new Date(row.cachedAt).getTime())
}

export function lastLibrary() {
  return offlineTransaction(['settings'], 'readonly', (settings) => result(settings.get('expectedLibrary')))
}

export function checkLibrary(library) {
  if (library?.protocol !== 1 || library.words !== true || typeof library.libraryId !== 'string' ||
      !/^[\w-]{1,64}$/.test(library.libraryId) ||
      typeof library.indexGeneration !== 'string' || !library.indexGeneration) throw new Error(WRONG_LIBRARY)
}

export function rememberLibrary(libraryId) {
  return offlineTransaction(['settings'], 'readwrite', async (settings) => {
    const previous = await result(settings.get('expectedLibrary'))
    if (typeof previous === 'string' && previous) return previous
    await result(settings.put(libraryId, 'expectedLibrary'))
    return libraryId
  })
}

export async function localWords(libraryId, query) {
  const terms = (query.match(/"[^"]+"|[^\s"]+/g) ?? []).map(tokenise).filter((term) => term.length)
  if (!terms.length) return []
  const [previews, packs] = await offlineTransaction(['previews', 'packs'], 'readonly', (...stores) =>
    Promise.all(stores.map((store) => result(store.index('library').getAll(libraryId)))))
  const copies = new Map()
  for (const row of previews) {
    if (validSnapshot(row, libraryId)) {
      const preview = row.preview instanceof Blob ? row.preview : undefined
      copies.set(itemKey(row.item), { item: row.item, cachedAt: row.cachedAt, preview })
    }
  }
  for (const pack of packs) {
    if (!validSnapshot(pack, libraryId) || !(pack.rendition instanceof Blob)) continue
    const key = itemKey(pack.item)
    const previous = copies.get(key)
    if (!previous?.pack) copies.set(key, { item: pack.item, cachedAt: pack.cachedAt, preview: previous?.preview, pack })
  }
  return [...copies.values()].filter(({ item }) => {
    const words = [item.title, item.snippet].map((text) => ' ' + tokenise(text).join(' ') + ' ')
    return terms.every((term) => words.some((field) => field.includes(' ' + term.join(' ') + ' ')))
  }).sort((a, b) => b.cachedAt - a.cachedAt || itemKey(a.item).localeCompare(itemKey(b.item)))
}
