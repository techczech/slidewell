import type { BrowserContext, Page } from 'playwright'

declare global {
  interface Window {
    importFinderAsset(path: string): Promise<Record<string, any>>
  }
}

// A string runs as native browser JavaScript. Vite rewrites import() in Vitest's
// modules, including functions that Playwright later serialises for the browser.
export function useFinderModules(target: BrowserContext | Page) {
  return target.addInitScript({ content: 'window.importFinderAsset = (path) => import(path)' })
}

type StoredItem = { libraryId: string; itemId: string; sourceRevision: string; title: string }
type StoredRow = { key: string; item: StoredItem; state?: string; preview?: Blob; rendition?: Blob; partial?: Blob }

export function snapshotFinderStorage(page: Page) {
  return page.evaluate(async () => {
    const { offlineTransaction, result } = await window.importFinderAsset('/finder-offline-db.js')
    const [previews, packs, operations, keys, values] = await offlineTransaction(
      ['previews', 'packs', 'operations', 'settings'], 'readonly',
      (previews: IDBObjectStore, packs: IDBObjectStore, operations: IDBObjectStore, settings: IDBObjectStore) =>
        Promise.all([result(previews.getAll()), result(packs.getAll()), result(operations.getAll()),
          result(settings.getAllKeys()), result(settings.getAll())])
    ) as [StoredRow[], StoredRow[], StoredRow[], string[], unknown[]]

    async function blobValue(blob: Blob | undefined) {
      if (!blob) return undefined
      const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
      const sha256 = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('')
      return { size: blob.size, type: blob.type, sha256 }
    }

    // Playwright cannot return Blobs as values. Keep their types, sizes and content hashes.
    const snapshotRows = (rows: StoredRow[]) => Promise.all(rows.map(async ({ preview, rendition, partial, ...row }) => ({
      ...row, preview: await blobValue(preview), rendition: await blobValue(rendition), partial: await blobValue(partial)
    })))
    return {
      settings: Object.fromEntries(keys.map((key, index) => [key, values[index]])),
      previews: await snapshotRows(previews),
      packs: await snapshotRows(packs),
      operations: await snapshotRows(operations)
    }
  })
}
