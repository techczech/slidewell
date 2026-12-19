import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { convertPptxToOutline } from '../src/main/convert'

// Data-loss regression: converting a PowerPoint into an existing talk folder used to overwrite
// <folder>-outline.md and same-named assets with no copy kept. Drives the real convert path with
// a stub extractor standing in for Core A's Python CLI.

// A folder holding an edited outline and assets/a.png, plus a stub extractor standing in for the
// Python CLI (called as `-m tools.unified_extractor.cli extract <pptx> --output <dir>`).
function talkFolder(): { root: string; outDir: string; stub: string } {
  const root = mkdtempSync(join(tmpdir(), 'sw-convert-test-'))
  const outDir = join(root, 'garden-talk')
  mkdirSync(join(outDir, 'assets'), { recursive: true })
  writeFileSync(join(outDir, 'garden-talk-outline.md'), 'MY EDITED OUTLINE\n')
  writeFileSync(join(outDir, 'assets', 'a.png'), 'MY OWN IMAGE')
  const deck = {
    metadata: { title: 'Garden Talk' },
    sections: [{ title: '', slides: [{ order: 0, title: 'Roses', content: [{ type: 'image', src: 'media/a.png', alt: 'rose' }] }] }]
  }
  const stub = join(root, 'stub-python.sh')
  writeFileSync(
    stub,
    `#!/bin/sh\nout="$6"\nmkdir -p "$out/deck/media"\nprintf '%s' '${JSON.stringify(deck)}' > "$out/deck/presentation.json"\nprintf 'NEW IMAGE' > "$out/deck/media/a.png"\n`
  )
  chmodSync(stub, 0o755)
  return { root, outDir, stub }
}

function convert(t: { root: string; outDir: string; stub: string }, answer: boolean) {
  return convertPptxToOutline(
    { archiveRoot: t.root, python: t.stub, pptxPath: join(t.root, 'deck.pptx'), outDir: t.outDir, ocr: false, confirmReplace: async () => answer },
    () => {}
  )
}

const snapshot = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true }))
    if (e.isFile()) out[join(e.parentPath, e.name).slice(dir.length)] = readFileSync(join(e.parentPath, e.name), 'utf8')
  return out
}

afterEach(() => vi.useRealTimers())

describe('convert into an existing talk folder', () => {
  it('keeps copies of the outline and same-named image it replaces, after naming them', async () => {
    const { root, outDir, stub } = talkFolder()
    const asked: { files: string[]; backupDir: string }[] = []
    const r = await convertPptxToOutline(
      {
        archiveRoot: root,
        python: stub,
        pptxPath: join(root, 'deck.pptx'),
        outDir,
        ocr: false,
        confirmReplace: async (files: string[], backupDir: string) => {
          asked.push({ files, backupDir })
          return true
        }
      },
      () => {}
    )

    expect(r.ok).toBe(true)
    // The warning named exactly the files that clash (the abstract did not exist).
    expect(asked).toHaveLength(1)
    expect(asked[0].files.sort()).toEqual(['assets/a.png', 'garden-talk-outline.md'])
    // The new conversion was written…
    expect(readFileSync(join(outDir, 'garden-talk-outline.md'), 'utf8')).toContain('### Roses')
    expect(readFileSync(join(outDir, 'assets', 'a.png'), 'utf8')).toBe('NEW IMAGE')
    // …and the earlier outline and image survive in the backup folder the warning named.
    const backups = readdirSync(outDir).filter((n) => n.startsWith('before-convert-'))
    expect(backups).toHaveLength(1)
    expect(join(outDir, backups[0])).toBe(asked[0].backupDir)
    // The outline copy is stored under a name no talk scanner (`*-outline.md`) picks up as a talk.
    expect(readFileSync(join(outDir, backups[0], 'garden-talk-outline.before-convert.md'), 'utf8')).toBe('MY EDITED OUTLINE\n')
    expect(readFileSync(join(outDir, backups[0], 'assets', 'a.png'), 'utf8')).toBe('MY OWN IMAGE')
  })

  it('also keeps a copy of a file that arrives while the warning is open', async () => {
    const { root, outDir, stub } = talkFolder()
    const abstract = join(outDir, 'garden-talk-abstract.md')
    const r = await convertPptxToOutline(
      {
        archiveRoot: root,
        python: stub,
        pptxPath: join(root, 'deck.pptx'),
        outDir,
        ocr: false,
        confirmReplace: async () => {
          writeFileSync(abstract, 'MY ABSTRACT, JUST SYNCED\n')
          return true
        }
      },
      () => {}
    )
    expect(r.ok).toBe(true)
    expect(readFileSync(abstract, 'utf8')).not.toContain('JUST SYNCED')
    const backup = readdirSync(outDir).find((n) => n.startsWith('before-convert-'))!
    expect(readFileSync(join(outDir, backup, 'garden-talk-abstract.before-convert.md'), 'utf8')).toBe('MY ABSTRACT, JUST SYNCED\n')
    expect(readFileSync(join(outDir, backup, 'garden-talk-outline.before-convert.md'), 'utf8')).toBe('MY EDITED OUTLINE\n')
  })

  it('two converts in the same second keep separate backups', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 8, 15, 30, 12))
    const t = talkFolder()
    expect((await convert(t, true)).ok).toBe(true)
    expect((await convert(t, true)).ok).toBe(true)
    const backups = readdirSync(t.outDir).filter((n) => n.startsWith('before-convert-')).sort()
    expect(backups).toEqual(['before-convert-2026-12-08-153012', 'before-convert-2026-12-08-153012-2'])
    expect(readFileSync(join(t.outDir, backups[0], 'garden-talk-outline.before-convert.md'), 'utf8')).toBe('MY EDITED OUTLINE\n')
    expect(readFileSync(join(t.outDir, backups[0], 'assets', 'a.png'), 'utf8')).toBe('MY OWN IMAGE')
  })

  it('Cancel leaves the folder untouched', async () => {
    const t = talkFolder()
    const before = snapshot(t.outDir)
    const r = await convert(t, false)
    expect(r.cancelled).toBe(true)
    expect(snapshot(t.outDir)).toEqual(before)
  })
})
