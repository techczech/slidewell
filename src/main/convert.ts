/**
 * Sideband PPTX → Outline conversion (ADR-0026 scenario B / design spec 2026-06-22, in git history).
 *
 * Throwaway by design: extract someone else's .pptx into a TEMP dir (never the archive store),
 * optionally OCR it sideband (a temp registry, read back), emit a mechanical Outline, copy the
 * referenced media into a user-chosen folder, then delete the temp. Nothing lands in the vault
 * or the archive registry — this is a distinct verb from `ingest` (which catalogues into Core A).
 */
import { execFile } from 'node:child_process'
import { mkdtempSync, mkdirSync, readdirSync, existsSync, readFileSync, writeFileSync, copyFileSync, rmSync, constants } from 'node:fs'
import { join, basename, dirname, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { runPythonStep } from './ingest'
import { sqlite3Binary } from './archive'
import { presentationJsonToOutline, buildAbstract, slugify } from './outline'

export interface ConvertOpts {
  archiveRoot: string
  python: string
  pptxPath: string
  outDir: string
  ocr: boolean
  /**
   * Asked once, after extraction, when the conversion would replace files already in `outDir`.
   * `files` are paths relative to `outDir`; `backupDir` is where copies of them will be kept
   * (an outline or abstract copy is stored there as `<name>.before-convert.md`, see backupName).
   * Resolve false to stop with nothing written. Without it, copies are still kept.
   */
  confirmReplace?: (files: string[], backupDir: string) => Promise<boolean>
}

export interface ConvertResult {
  ok: boolean
  cancelled?: boolean
  outDir?: string
  error?: string
}

/** macOS Vision OCR helper, shipped with ppt-archive (tools/ocr). Mirrors the Settings deps probe. */
export function findOcrTool(archiveRoot: string): { available: boolean; detail: string } {
  const bin = join(archiveRoot, 'tools', 'ocr', 'vision_ocr')
  const swift = join(archiveRoot, 'tools', 'ocr', 'vision_ocr.swift')
  if (existsSync(bin)) return { available: true, detail: bin }
  if (existsSync(swift)) return { available: true, detail: swift }
  return { available: false, detail: 'tools/ocr/vision_ocr(.swift) not found' }
}

/** Read OCR text from a sideband registry's media.db, keyed by rel_path (== image.src). */
function readOcrText(mediaDbPath: string): Promise<Record<string, string>> {
  return new Promise((resolve) => {
    if (!existsSync(mediaDbPath)) {
      resolve({})
      return
    }
    execFile(
      sqlite3Binary(),
      ['-json', '-readonly', `file:${mediaDbPath}?mode=ro`, "SELECT rel_path, text FROM ocr_assets WHERE kind='image' AND text IS NOT NULL"],
      { timeout: 15000, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve({})
          return
        }
        try {
          const rows = JSON.parse((stdout || '').trim() || '[]') as Array<{ rel_path: string; text: string }>
          const map: Record<string, string> = {}
          for (const r of rows) if (r.rel_path) map[r.rel_path] = r.text || ''
          resolve(map)
        } catch {
          resolve({})
        }
      }
    )
  })
}

function today(): string {
  return new Date().toISOString().slice(0, 10)
}

/** Local time as YYYY-MM-DD-HHMMSS, for the backup folder name. */
function stamp(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** A free `before-convert-<stamp>[-N]` name in outDir (the folder is created only when copying). */
function freeBackupName(outDir: string, base: string): string {
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`
    if (!existsSync(join(outDir, name))) return name
  }
}

/** Create the backup folder exclusively, taking the next `-N` suffix if another run got there first. */
function reserveBackupDir(outDir: string, base: string): string {
  for (let n = 1; ; n++) {
    const dir = join(outDir, n === 1 ? base : `${base}-${n}`)
    try {
      mkdirSync(dir)
      return dir
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
}

/**
 * Where a replaced file's copy is stored inside the backup folder. Outline and abstract copies get a
 * `.before-convert.md` ending so no talk scanner (SlideWell's or TalkWeaver's, which match
 * `*-outline.md`) mistakes the backup folder for a second talk. Images keep their names.
 */
export function backupName(rel: string): string {
  return /\.md$/i.test(rel) ? rel.replace(/\.md$/i, '.before-convert.md') : rel
}

// One conversion per destination folder at a time, so two runs never share a backup or interleave writes.
const converting = new Set<string>()

export async function convertPptxToOutline(opts: ConvertOpts, onLine: (s: string) => void): Promise<ConvertResult> {
  const key = resolve(opts.outDir)
  if (converting.has(key)) return { ok: false, error: `A conversion into “${basename(opts.outDir)}” is already running.` }
  converting.add(key)
  try {
    return await convertInto(opts, onLine)
  } finally {
    converting.delete(key)
  }
}

async function convertInto(opts: ConvertOpts, onLine: (s: string) => void): Promise<ConvertResult> {
  const tmp = mkdtempSync(join(tmpdir(), 'sw-convert-'))
  const extracted = join(tmp, 'extracted')
  try {
    // 1. Extract into the temp dir (NOT the archive store). cwd=archiveRoot so `tools.*` import.
    onLine(`Converting ${basename(opts.pptxPath)} → Outline (mechanical, throwaway)`)
    const code = await runPythonStep(
      opts.python,
      opts.archiveRoot,
      { label: 'Extract', args: ['-m', 'tools.unified_extractor.cli', 'extract', opts.pptxPath, '--output', extracted] },
      onLine
    )
    if (code !== 0) return { ok: false, error: `extraction failed (exit ${code})` }

    // 2. Locate <extracted>/<stem>/presentation.json
    let presDir: string | null = null
    try {
      for (const d of readdirSync(extracted, { withFileTypes: true })) {
        if (d.isDirectory() && existsSync(join(extracted, d.name, 'presentation.json'))) {
          presDir = join(extracted, d.name)
          break
        }
      }
    } catch {
      /* extracted dir missing → handled below */
    }
    if (!presDir) return { ok: false, error: 'no presentation.json produced by the extractor' }

    let doc: unknown
    try {
      doc = JSON.parse(readFileSync(join(presDir, 'presentation.json'), 'utf8'))
    } catch (e) {
      return { ok: false, error: `could not read presentation.json: ${(e as Error).message}` }
    }

    // 3. Optional sideband OCR — run the real CLI against the temp dir as a throwaway archive root,
    //    then read its media.db back. Any failure degrades to no-OCR (the Outline still emits).
    let ocrBySrc: Record<string, string> = {}
    if (opts.ocr) {
      const tool = findOcrTool(opts.archiveRoot)
      if (!tool.available) {
        onLine('⚠ OCR skipped — macOS Vision helper not found (tools/ocr). The Outline omits image text.')
      } else {
        mkdirSync(join(tmp, 'registry'), { recursive: true })
        const ocrCode = await runPythonStep(
          opts.python,
          opts.archiveRoot,
          { label: 'OCR images', args: ['-m', 'tools.ocr.cli', tmp, 'ingest-all', '--no-renders'] },
          onLine
        )
        if (ocrCode === 0) {
          ocrBySrc = await readOcrText(join(tmp, 'registry', 'media.db'))
          onLine(`OCR: text recovered for ${Object.keys(ocrBySrc).length} image(s)`)
        } else {
          onLine(`⚠ OCR step failed (exit ${ocrCode}) — continuing without image text`)
        }
      }
    }

    // 4. Emit the Outline + abstract + assets into the user-chosen folder. Never destroy what is
    //    already there: name every file this would replace, and keep a copy of each first.
    const { markdown, assets } = presentationJsonToOutline(doc, { ocrBySrc })
    const slug = slugify(basename(opts.outDir)) || 'converted'
    const titleMatch = /\ntitle: "(.*)"/.exec(markdown)
    const title = titleMatch ? titleMatch[1] : slug
    const outlineRel = `${slug}-outline.md`
    const abstractRel = `${slug}-abstract.md`
    const assetRels = new Map<string, string>() // rel path in outDir → source in presDir
    for (const src of assets) {
      const from = join(presDir, src)
      if (existsSync(from)) assetRels.set(join('assets', basename(src)), from)
      else onLine(`⚠ media missing, reference kept: ${src}`)
    }
    const findClashing = (): string[] => [outlineRel, abstractRel, ...assetRels.keys()].filter((rel) => existsSync(join(opts.outDir, rel)))
    let clashing = findClashing()
    let backupDir: string | null = null
    if (clashing.length > 0) {
      const base = `before-convert-${stamp()}`
      if (opts.confirmReplace && !(await opts.confirmReplace(clashing, join(opts.outDir, freeBackupName(opts.outDir, base))))) {
        onLine(`Cancelled — nothing in ${basename(opts.outDir)} was changed.`)
        return { ok: false, cancelled: true }
      }
      clashing = findClashing() // look again: a file may have arrived (a sync, another app) while the warning was open
      backupDir = reserveBackupDir(opts.outDir, base)
      for (const rel of clashing) {
        const to = join(backupDir, backupName(rel))
        mkdirSync(dirname(to), { recursive: true })
        copyFileSync(join(opts.outDir, rel), to, constants.COPYFILE_EXCL) // a failure throws → nothing is overwritten
      }
      onLine(`Kept copies of ${clashing.length} file(s) it replaces in ${basename(backupDir)}`)
    }

    // From here on a failure leaves the folder part-converted: say where the copies are.
    const failed: string[] = []
    const write = (rel: string, act: () => void): void => {
      try {
        act()
      } catch (e) {
        failed.push(rel)
        onLine(`⚠ could not write ${rel}: ${(e as Error).message}`)
      }
    }
    write('assets', () => mkdirSync(join(opts.outDir, 'assets'), { recursive: true }))
    write(outlineRel, () => writeFileSync(join(opts.outDir, outlineRel), markdown, 'utf8'))
    write(abstractRel, () => writeFileSync(join(opts.outDir, abstractRel), buildAbstract({ title, sourcePptx: basename(opts.pptxPath), date: today() }), 'utf8'))
    let copied = 0
    for (const [rel, from] of assetRels) write(rel, () => (copyFileSync(from, join(opts.outDir, rel)), copied++))
    if (failed.length > 0) {
      const where = backupDir ? ` The files it replaced are kept in ${join(basename(opts.outDir), basename(backupDir))}.` : ''
      return { ok: false, error: `The conversion could not write ${failed.join(', ')}; the folder is only partly converted.${where}` }
    }
    onLine(`✓ done — wrote ${slug}-outline.md + ${copied} asset(s)`)
    return { ok: true, outDir: opts.outDir }
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true })
    } catch {
      /* best-effort cleanup */
    }
  }
}
