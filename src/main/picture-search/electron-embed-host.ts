/**
 * The Electron half of the embedder: the hidden window and the swembed:// protocol that serves its
 * page, ONNX Runtime Web's files and the verified model files. The window is sandboxed and
 * context-isolated, cannot navigate (a navigation after the first load counts as the window being
 * gone) or open windows, is destroyed exactly once, and only its own webContents is heard on the
 * embedder IPC channels.
 */
import { BrowserWindow, ipcMain, net, protocol } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
// ONNX Runtime Web ships as these three files only: the WebGPU build and the one runtime it names.
import ORT_JS from '../../../node_modules/onnxruntime-web/dist/ort.webgpu.min.js?asset'
import ORT_RUNTIME_JS from '../../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs?asset'
import ORT_RUNTIME_WASM from '../../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm?asset'
import PAGE_JS from './embedder-page.js?raw'
import { MODEL_FILES } from './model-manifest'
import type { EmbedHost, HostEvents, HostFactory } from './webgpu-embedder'

export const EMBED_SCHEME = 'swembed'
const ORIGIN = `${EMBED_SCHEME}://ort/`
const PAGE = '<!doctype html><meta charset="utf-8"><title>picture search</title><script src="ort.webgpu.min.js"></script><script src="embedder-page.js"></script>'
const CSP = "default-src 'none'; script-src swembed: 'wasm-unsafe-eval'; connect-src swembed:"
const MIME: Record<string, string> = { js: 'text/javascript', mjs: 'text/javascript', wasm: 'application/wasm', html: 'text/html' }
const MODEL_PATHS = new Set(MODEL_FILES.filter((f) => f.path.startsWith('onnx/')).map((f) => f.path))

/** ONNX Runtime Web's files by the name the page asks for; the build copies them into out/main. */
const ORT_FILES = new Map([
  ['ort.webgpu.min.js', ORT_JS],
  ['ort-wasm-simd-threaded.asyncify.mjs', ORT_RUNTIME_JS],
  ['ort-wasm-simd-threaded.asyncify.wasm', ORT_RUNTIME_WASM]
])

/** Serve the hidden page, ONNX Runtime Web and the model's ONNX files. Call once, after app ready. */
export function registerEmbedProtocol(modelDir: () => string): void {
  protocol.handle(EMBED_SCHEME, async (request) => {
    const url = new URL(request.url)
    const name = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
    const headers = (type: string): Record<string, string> => ({ 'content-type': type, 'content-security-policy': CSP })
    if (url.host !== 'ort') return new Response('not found', { status: 404 })
    if (name === 'embedder.html') return new Response(PAGE, { headers: headers(MIME.html) })
    if (name === 'embedder-page.js') return new Response(PAGE_JS, { headers: headers(MIME.js) })
    let file = ORT_FILES.get(name)
    if (name.startsWith('model/') && MODEL_PATHS.has(name.slice(6))) file = join(modelDir(), name.slice(6))
    if (!file || !existsSync(file)) return new Response('not found', { status: 404 })
    const res = await net.fetch(pathToFileURL(file).toString())
    const ext = name.split('.').pop() ?? ''
    return new Response(res.body, { headers: headers(MIME[ext] ?? 'application/octet-stream') })
  })
}

const embedWindows = new WeakSet<BrowserWindow>()
export const isEmbedWindow = (win: BrowserWindow): boolean => embedWindows.has(win)

/** Hidden-window host for WebGpuEmbedder. */
export function electronEmbedHost(preloadPath: string): HostFactory {
  return (ev: HostEvents): EmbedHost => {
    const win = new BrowserWindow({
      show: false,
      width: 200,
      height: 200,
      webPreferences: { preload: preloadPath, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
    })
    embedWindows.add(win)
    const wc = win.webContents
    let gone = false
    let destroyed = false
    let loaded = false
    // IPC from the page: only this window is heard, and nothing thrown here reaches Electron.
    const guard = (fn: () => void): void => {
      try {
        fn()
      } catch {
        /* a bad message must never throw out of an IPC callback */
      }
    }
    const onReady = (e: Electron.IpcMainEvent, r: unknown): void => {
      if (e.sender === wc) guard(() => ev.onReady(r))
    }
    const onReply = (e: Electron.IpcMainEvent, id: unknown, r: unknown): void => {
      if (e.sender === wc) guard(() => ev.onReply(id, r))
    }
    const cleanup = (): void => {
      ipcMain.removeListener('embedder:ready', onReady)
      ipcMain.removeListener('embedder:reply', onReply)
    }
    const destroy = (): void => {
      gone = true
      cleanup()
      if (destroyed) return
      destroyed = true
      if (!win.isDestroyed()) win.destroy()
    }
    // Any way the window stops being usable: tell the embedder once (it resets and calls destroy).
    const fail = (reason: string): void => {
      if (gone) return
      gone = true
      cleanup()
      guard(() => ev.onGone(reason))
      destroy() // in case the embedder did not
    }
    ipcMain.on('embedder:ready', onReady)
    ipcMain.on('embedder:reply', onReply)
    // The page never navigates: page-initiated navigation is refused, and any navigation of the main
    // frame after the first load (which would destroy the command document) counts as gone.
    wc.on('will-navigate', (e) => e.preventDefault())
    wc.on('will-redirect', (e, url) => {
      if (loaded || !url.startsWith(ORIGIN)) e.preventDefault()
    })
    wc.on('did-start-navigation', (e) => {
      if (loaded && e.isMainFrame && !e.isSameDocument) fail('navigated away')
    })
    wc.on('did-navigate', () => {
      if (loaded) fail('navigated away')
    })
    wc.once('did-finish-load', () => {
      loaded = true
    })
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('render-process-gone', (_e, d) => fail(`stopped (${d.reason})`))
    win.on('closed', () => fail('closed'))
    win.loadURL(`${ORIGIN}embedder.html`).catch((e) => fail(`could not load (${(e as Error)?.message ?? e})`))
    return {
      send: (id, name, payload) => {
        if (!destroyed && !wc.isDestroyed()) wc.send('embedder:cmd', id, name, payload)
      },
      destroy
    }
  }
}
