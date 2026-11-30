const MAX_RENDITION_BYTES = 20 * 1024 * 1024
const TYPES = ['image/png', 'image/jpeg', 'image/webp']

export class RenditionResponseError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export async function requestRendition(item, signal, request = (path, signal) => fetch(path, { signal, redirect: 'error' })) {
  if (typeof item.ref !== 'string' || !/^[a-f0-9-]{36}$/.test(item.ref)) {
    throw new Error('A current finder result is required.')
  }
  const response = await request('/api/download/' + item.ref, signal)
  if (!response.ok) {
    const error = await response.json().catch(() => undefined)
    throw new RenditionResponseError(response.status, error?.error ?? 'Rendition unavailable.')
  }
  const type = response.headers.get('Content-Type')
  const expected = response.headers.get('X-SlideWell-SHA256')
  const size = Number(response.headers.get('Content-Length'))
  if (!TYPES.includes(type) || !/^[a-f0-9]{64}$/.test(expected ?? '') ||
      !Number.isSafeInteger(size) || size <= 0 || size > MAX_RENDITION_BYTES || !response.body) {
    await response.body?.cancel()
    throw new Error('The host did not return a verifiable rendition.')
  }
  return { type, expected, size, body: response.body }
}

export async function verifyDownload(rendition, expected, size, signal) {
  const bytes = await rendition.arrayBuffer()
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    (byte) => byte.toString(16).padStart(2, '0')).join('')
  signal?.throwIfAborted()
  if (bytes.byteLength !== size || sha256 !== expected) {
    throw new Error('The download did not match its expected hash. Try again.')
  }
  return { rendition, sha256 }
}

export async function downloadRendition(item, signal, request, maxBytes = MAX_RENDITION_BYTES) {
  const { type, expected, size, body } = await requestRendition(item, signal, request)
  if (size > maxBytes) {
    await body.cancel()
    throw new Error('The pin budget would be exceeded.')
  }
  const blob = await new Response(body, { headers: { 'Content-Type': type } }).blob()
  return verifyDownload(blob, expected, size, signal)
}
