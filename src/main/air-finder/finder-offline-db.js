// All material stays in the browser profile at this origin. The host has no read or write route to it.
export function result(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

let opening

function open() {
  if (opening) return opening
  const request = indexedDB.open('slidewell-air-finder', 3)
  request.onupgradeneeded = ({ oldVersion }) => {
    const db = request.result
    if (oldVersion < 1) {
      db.createObjectStore('previews', { keyPath: 'key' }).createIndex('library', 'item.libraryId')
      db.createObjectStore('settings')
    }
    if (oldVersion < 2) {
      db.createObjectStore('packs', { keyPath: 'key' }).createIndex('library', 'item.libraryId')
    }
    if (oldVersion < 3) {
      db.createObjectStore('operations', { keyPath: 'key' }).createIndex('library', 'item.libraryId')
    }
  }
  opening = result(request).then((db) => {
    db.onversionchange = () => {
      db.close()
      opening = undefined
    }
    return db
  }).catch((error) => {
    opening = undefined
    throw error
  })
  return opening
}

export async function offlineTransaction(names, mode, action) {
  const db = await open()
  const transaction = db.transaction(names, mode)
  const done = new Promise((resolve, reject) => {
    transaction.oncomplete = resolve
    transaction.onabort = () => reject(transaction.error ?? new Error('Local storage write cancelled'))
  })
  try {
    const value = await action(...names.map((name) => transaction.objectStore(name)))
    await done
    return value
  } catch (error) {
    try { transaction.abort() } catch { /* It may already have aborted. */ }
    await done.catch(() => {})
    throw error
  }
}

export async function forgetLibrary(libraryId) {
  // An omitted key would select the whole index. Require an explicit library.
  if (typeof libraryId !== 'string' || !libraryId) throw new TypeError('A library ID is required')
  await offlineTransaction(['previews', 'packs', 'operations', 'settings'], 'readwrite',
    async (previews, packs, operations, settings) => {
      for (const [store, counter, size] of [
        [previews, 'previewBytes', 'bytes'],
        [packs, 'pinBytes', 'bytes'],
        [operations, 'pendingPinBytes', 'reservedBytes']
      ]) {
        const rows = await result(store.index('library').getAll(libraryId))
        let removed = 0
        for (const row of rows) {
          await result(store.delete(row.key))
          if (Number.isSafeInteger(row[size]) && row[size] > 0) removed += row[size]
        }
        if (removed) {
          const total = await result(settings.get(counter))
          await result(settings.put(Math.max(0, (total ?? 0) - removed), counter))
        }
      }
      if (await result(settings.get('expectedLibrary')) === libraryId) {
        await result(settings.delete('expectedLibrary'))
      }
    })
}
