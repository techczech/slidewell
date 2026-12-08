import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { convertPptxToOutline } from '../src/main/convert'

// Data-loss regression: converting a PowerPoint into an existing talk folder used to overwrite
// <folder>-outline.md and same-named assets with no copy kept. Drives the real convert path with
// a stub extractor standing in for Core A's Python CLI.
describe('convert into an existing talk folder', () => {
  it('keeps copies of the outline and same-named image it replaces, after naming them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sw-convert-test-'))
    const outDir = join(root, 'garden-talk')
    mkdirSync(join(outDir, 'assets'), { recursive: true })
    writeFileSync(join(outDir, 'garden-talk-outline.md'), 'MY EDITED OUTLINE\n')
    writeFileSync(join(outDir, 'assets', 'a.png'), 'MY OWN IMAGE')

    // Stub "python": called as `-m tools.unified_extractor.cli extract <pptx> --output <dir>`.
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
    expect(readFileSync(join(outDir, backups[0], 'garden-talk-outline.md'), 'utf8')).toBe('MY EDITED OUTLINE\n')
    expect(readFileSync(join(outDir, backups[0], 'assets', 'a.png'), 'utf8')).toBe('MY OWN IMAGE')
  })
})
