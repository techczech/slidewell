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
