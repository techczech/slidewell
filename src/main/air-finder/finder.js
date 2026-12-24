import { previewCatalogue } from './finder-preview-catalogue.js'
import { downloadRendition, verifyDownload } from './finder-rendition-download.js'
import { checkLibrary, lastLibrary, localWords, rememberLibrary } from './finder-local-words.js'
import { forgetLibrary } from './finder-offline-db.js'
import { resumeMatchingPacks } from './finder-pack-requests.js'

const byId = (id) => document.getElementById(id)
const connection = byId('connection')
const searchForm = byId('search')
const status = byId('status')
const results = byId('results')
const detail = byId('detail')
const similar = byId('similar')
const transfer = byId('transfer')
const provenance = byId('provenance')
let selection
let searchRequest = new AbortController()
let selectionRequest
let localSelection
let provenanceUrl
let libraryId
let differentKeptLibrary
let shellRegistered = false
const cache = previewCatalogue()
const forgetCopy = document.createElement('button')
forgetCopy.type = 'button'
forgetCopy.hidden = true
// Provisional mismatch copy and action label, pending the owner's wording decision.
const differentLibraryMessage = 'This is a different library from the one kept on this computer.'
forgetCopy.textContent = 'Forget the kept copy'
const forgetScope = document.createElement('small')
forgetScope.id = 'forget-copy-scope'
forgetScope.hidden = true
forgetScope.textContent = 'This removes its kept previews, words, pinned packs and pending operations from this browser.'
forgetCopy.setAttribute('aria-describedby', forgetScope.id)
connection.after(forgetScope, forgetCopy)
const deferredPreviews = new WeakMap()
const visiblePreviews = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) continue
    visiblePreviews.unobserve(target)
    deferredPreviews.get(target)?.()
    deferredPreviews.delete(target)
  }
})

class HostUnavailable extends Error {
  constructor() {
    super('The host is offline or the connection was lost. Reconnect and try again.')
  }
}

async function request(path, signal) {
  let response
  try {
    response = await fetch(path, { signal, redirect: 'manual' })
  } catch (error) {
    signal?.throwIfAborted()
    if (!(error instanceof TypeError)) throw error
    throw new HostUnavailable()
  }
  if (response.type === 'opaqueredirect') throw new Error('Check your finder connection.')
  if (!response.ok) throw new Error((await response.json()).error)
  return response
}

async function describe(signal) {
  const library = await (await request('/api/library', signal)).json()
  signal.throwIfAborted()
  checkLibrary(library)
  // Saving the local copy is optional for a valid live library.
  const kept = await rememberLibrary(library.libraryId).catch(() => undefined)
  signal.throwIfAborted()
  libraryId = library.libraryId
  differentKeptLibrary = kept === libraryId ? undefined : kept
  forgetScope.hidden = forgetCopy.hidden = !differentKeptLibrary
  meaningOption().disabled = !library.meaning
  connection.textContent = differentKeptLibrary ? differentLibraryMessage
    : library.meaning ? libraryId : libraryId + ' · Meaning unavailable'
  byId('match').hidden = !library.meaning
  byId('related').hidden = !library.meaning
  byId('query').placeholder = library.meaning ? 'Words you remember or a topic' : 'Words you remember'
  if (!library.meaning) byId('mode').value = 'words'
  if (!shellRegistered && navigator.serviceWorker) {
    shellRegistered = true
    // This worker only saves static shell assets. Result data lives in the browser's IndexedDB.
    void navigator.serviceWorker.register('/finder-offline-shell.js').catch(() => { shellRegistered = false })
  }
  return library
}

const meaningOption = () => byId('mode').querySelector('option[value=meaning]')

forgetCopy.addEventListener('click', async () => {
  const previous = differentKeptLibrary
  if (!previous || forgetCopy.disabled) return
  forgetCopy.disabled = true
  try {
    await forgetLibrary(previous)
  } catch {
    status.textContent = 'Could not forget the kept copy. Try again.'
    return
  } finally {
    forgetCopy.disabled = false
  }
  if (differentKeptLibrary !== previous) return
  differentKeptLibrary = undefined
  forgetScope.hidden = forgetCopy.hidden = true
  if (byId('query').value.trim()) searchForm.requestSubmit()
  else {
    const { signal } = searchRequest
    void describe(signal).catch((error) => {
      if (!signal.aborted) connection.textContent = error.message
    })
  }
})

function showOffline(error) {
  connection.textContent = error.message
  forgetScope.hidden = forgetCopy.hidden = true
  byId('match').hidden = false
  meaningOption().disabled = true
}

const formatTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const formatAge = new Intl.RelativeTimeFormat(undefined, { numeric: 'always' })

function cacheTime(cachedAt) {
  const time = document.createElement('time')
  const date = new Date(cachedAt)
  time.dateTime = date.toISOString()
  time.title = formatTime.format(date)
  const minutes = Math.max(0, Math.floor((Date.now() - cachedAt) / 60_000))
  const age = minutes >= 1440 ? formatAge.format(-Math.floor(minutes / 1440), 'day')
    : minutes >= 60 ? formatAge.format(-Math.floor(minutes / 60), 'hour')
      : minutes ? formatAge.format(-minutes, 'minute') : 'less than a minute ago'
  time.textContent = 'Cached ' + age
  return time
}

function resetDetail() {
  selectionRequest?.abort()
  selection = undefined
  localSelection = undefined
  detail.hidden = true
  similar.replaceChildren()
  byId('neighbours').hidden = true
  provenance.hidden = true
  if (provenanceUrl) URL.revokeObjectURL(provenanceUrl)
  provenanceUrl = undefined
  transfer.textContent = ''
  byId('download').disabled = false
  byId('related').disabled = false
}

function showPreview(image, item, signal, defer = false, local) {
  async function load() {
    if (signal.aborted) return
    const blob = local ? local.preview : await cache.preview(item, signal, !differentKeptLibrary).catch(() => undefined)
    if (blob && !signal.aborted) {
      const url = URL.createObjectURL(blob)
      image.addEventListener('load', () => URL.revokeObjectURL(url), { once: true, signal })
      image.addEventListener('error', () => URL.revokeObjectURL(url), { once: true, signal })
      signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true })
      image.src = url
    }
  }
  if (defer) {
    deferredPreviews.set(image, load)
    visiblePreviews.observe(image)
    signal.addEventListener('abort', () => visiblePreviews.unobserve(image), { once: true })
  } else {
    void load()
  }
}

function render(target, items, signal, cached) {
  target.replaceChildren(...items.map((item, index) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'card'
    button.setAttribute('aria-pressed', 'false')
    const image = document.createElement('img')
    image.alt = ''
    const local = cached?.[index]
    showPreview(image, item, signal, index > 2, local)
    const heading = document.createElement('strong')
    heading.textContent = item.title
    const source = document.createElement('small')
    source.textContent = item.source + ' · ' + item.reason
    if (local) source.append(' · ', cacheTime(local.cachedAt))
    button.append(image, heading, source)
    button.addEventListener('click', () => {
      for (const card of document.querySelectorAll('.card[aria-pressed="true"]')) {
        card.setAttribute('aria-pressed', 'false')
      }
      select(item, local)
      button.setAttribute('aria-pressed', 'true')
    })
    return button
  }))
}

function select(item, local) {
  resetDetail()
  selection = item
  localSelection = local
  selectionRequest = new AbortController()
  const preview = byId('preview')
  preview.removeAttribute('src')
  showPreview(preview, item, selectionRequest.signal, false, local)
  preview.alt = item.title
  byId('title').textContent = item.title
  byId('source').textContent = item.source + ' · ' + item.libraryId
  if (local) {
    byId('source').append(' · ', cacheTime(local.cachedAt))
    byId('download').disabled = !local.pack
    byId('related').disabled = true
  }
  byId('snippet').textContent = item.snippet
  byId('download').textContent = item.corpusId === 'slides' ? 'Download slide render' : 'Download image'
  detail.hidden = false
}

searchForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  const q = byId('query').value.trim()
  if (!q) return
  searchRequest.abort()
  searchRequest = new AbortController()
  const { signal } = searchRequest
  resetDetail()
  results.replaceChildren()
  status.textContent = 'Searching…'
  const chosenMode = byId('mode').value
  try {
    const library = await describe(signal)
    const query = new URLSearchParams({ q, mode: byId('mode').value })
    const { items } = await (await request('/api/search?' + query, signal)).json()
    if (signal.aborted) return
    if (!items.every((item) => item.libraryId === library.libraryId)) {
      throw new Error('A different library or finder version answered. Check your connection.')
    }
    if (!differentKeptLibrary) await cache.remember(library, items).catch(() => {})
    if (signal.aborted) return
    render(results, items, signal)
    if (!differentKeptLibrary) void resumeMatchingPacks(library, items).catch(() => {})
    status.textContent = items.length ? `${items.length} shown` : 'No matches in the available library.'
  } catch (error) {
    if (signal.aborted) return
    if (!(error instanceof HostUnavailable)) {
      status.textContent = error.message
      return
    }
    showOffline(error)
    let cached
    if (chosenMode === 'words') {
      const expected = libraryId ?? await lastLibrary().catch(() => undefined)
      if (expected && !signal.aborted) cached = await localWords(expected, q).catch(() => undefined)
    }
    if (signal.aborted) return
    if (!cached) {
      status.textContent = 'Connect to search the full library.'
      return
    }
    render(results, cached.map(({ item }) => ({ ...item, reason: 'Words' })), signal, cached)
    status.textContent = cached.length
      ? cached.length + ' shown from the cached subset. Connect to search the full library.'
      : 'No matches in the cached subset. Connect to search the full library.'
  }
})

byId('related').addEventListener('click', async () => {
  const item = selection
  if (!item || localSelection) return
  const { signal } = selectionRequest
  const button = byId('related')
  button.disabled = true
  byId('neighbours').hidden = true
  transfer.textContent = 'Finding similar items…'
  try {
    const { items } = await (await request('/api/related/' + item.ref, signal)).json()
    if (signal.aborted) return
    if (!items.every((entry) => entry.libraryId === item.libraryId)) {
      throw new Error('A different library or finder version answered. Check your connection.')
    }
    if (!differentKeptLibrary) await cache.remember({ libraryId: item.libraryId }, items).catch(() => {})
    if (signal.aborted) return
    render(similar, items, signal)
    byId('neighbours').hidden = !items.length
    transfer.textContent = items.length ? '' : 'No similar items in this library.'
  } catch (error) {
    if (!signal.aborted) transfer.textContent = error.message
  } finally {
    if (!signal.aborted) button.disabled = false
  }
})

byId('download').addEventListener('click', async () => {
  const item = selection
  const local = localSelection
  if (!item || (local && !local.pack)) return
  const { signal } = selectionRequest
  const button = byId('download')
  button.disabled = true
  transfer.textContent = 'Verifying the full-size rendition…'
  try {
    const { rendition, sha256 } = local
      ? await verifyDownload(local.pack.rendition, local.pack.sha256, local.pack.rendition.size, signal)
      : await downloadRendition(item, signal, request)
    if (signal.aborted) return
    const filename = 'slidewell-' + sha256.slice(0, 12)
    const url = URL.createObjectURL(rendition)
    const link = document.createElement('a')
    link.href = url
    link.download = filename + '.' + rendition.type.split('/')[1]
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
    const { libraryId, corpusId, itemId, source, sourceRevision, indexGeneration, title } = local?.pack.item ?? item
    const localProvenance = local ? { cachedAt: new Date(local.pack.cachedAt).toISOString() } : {}
    if (provenanceUrl) URL.revokeObjectURL(provenanceUrl)
    provenanceUrl = URL.createObjectURL(new Blob(
      [JSON.stringify({ libraryId, corpusId, itemId, source, sourceRevision, indexGeneration, title, sha256, ...localProvenance }, null, 2)],
      { type: 'application/json' }
    ))
    provenance.href = provenanceUrl
    provenance.download = filename + '.json'
    provenance.hidden = false
    transfer.textContent = 'Verified. Your browser is saving the rendition.'
  } catch (error) {
    if (!signal.aborted) transfer.textContent = error.message
  } finally {
    if (!signal.aborted) button.disabled = false
  }
})

const initialSignal = searchRequest.signal
describe(initialSignal).catch(async (error) => {
  if (initialSignal.aborted) return
  connection.textContent = error.message
  if (error instanceof HostUnavailable && await lastLibrary().catch(() => undefined) && !initialSignal.aborted) {
    showOffline(error)
  }
})
