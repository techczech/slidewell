import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { stampMigration, STAMP_FILE } from '../src/main/settings-migration'

vi.mock('node:fs', async (loadOriginal) => {
  const fs = await loadOriginal<typeof import('node:fs')>()
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) }
})

it('clears a partial migration stamp stage and allows a retry on the same clock tick', async () => {
  const original = await vi.importActual<typeof import('node:fs')>('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'sw-settings-stage-'))
  const files = ['settings.json', STAMP_FILE].sort()
  const stampPath = join(dir, STAMP_FILE)
  const old = '{"format":"slidewell-settings-migration","at":1,"version":"earlier","legacy":{}}\n'
  const migrate = () => stampMigration(dir, 'new', { kind: 'first', legacy: { 'library.convertOcr': true }, at: 2 })
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1780000000000)
  try {
    original.writeFileSync(join(dir, 'settings.json'), '{"format":"bridle-settings"}')
    original.writeFileSync(stampPath, old)
    vi.mocked(writeFileSync).mockImplementationOnce((file, bytes, options) => {
      const contents = typeof bytes === 'string' ? Buffer.from(bytes) : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      original.writeFileSync(file, contents.subarray(0, 5), options)
      throw Object.assign(new Error('test refuses the staged stamp write'), { code: 'ENOSPC' })
    })
    expect(migrate).toThrow('test refuses the staged stamp write')
    expect(readFileSync(stampPath, 'utf8')).toBe(old)
    expect(readdirSync(dir).sort()).toEqual(files)

    expect(migrate()).toBe(true)
    expect(JSON.parse(readFileSync(stampPath, 'utf8'))).toMatchObject({ at: 2, version: 'new' })
    expect(readdirSync(dir).sort()).toEqual(files)
  } finally {
    clock.mockRestore()
    vi.mocked(writeFileSync).mockRestore()
    rmSync(dir, { recursive: true, force: true })
  }
})
