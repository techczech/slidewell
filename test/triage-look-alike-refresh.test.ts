import { mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { expect, it } from 'vitest'
import {
  importSelectedTriage, listTriage, listTriageLookAlikes, recordTriageKeeper, scanTriageSource,
  setTriageDecision, triageCounts
} from '../src/main/triage'
import { searchWell } from '../src/main/well'
import { triageLookAlikeFixture } from './triage-look-alike-fixture'

it('keeps the recorded Triage states across a scan and imports only the chosen keeper', async () => {
  const f = await triageLookAlikeFixture()
  const captures = join(f.root, 'captures')
  const archive = join(f.root, 'archive')
  const ocr = join(archive, 'tools', 'ocr')
  mkdirSync(captures)
  mkdirSync(ocr, { recursive: true })
  writeFileSync(join(ocr, 'vision_ocr'), '#!/bin/sh\nprintf \'%s\\n\' \'{"text":"comparison"}\'\n', { mode: 0o700 })
  writeFileSync(join(f.root, 'well.db'), '', { flag: 'wx' })

  const originals = new Map<string, Buffer>()
  async function addCapture(filename: string, shade: number) {
    const file = join(captures, filename)
    const bytes = await sharp({ create: { width: 24, height: 16, channels: 3, background: { r: shade, g: 60, b: 120 } } }).png().toBuffer()
    writeFileSync(file, bytes)
    const date = new Date(Date.UTC(2026, 10, 28, 0, 0, shade))
    utimesSync(file, date, date)
    originals.set(filename, bytes)
  }

  const scope = { sort: 'date-asc' } as const
  const inState = async (state: string) =>
    (await listTriage(f.root, '', state, scope.sort)).map((r) => r.filename)
  const decisions = () => f.sql((db) => db.prepare('SELECT * FROM triage_decisions ORDER BY hash').all())
  const groups = () => listTriageLookAlikes(f.root, scope)

  await addCapture('base.png', 30)
  await addCapture('annotated.png', 52)
  expect(await scanTriageSource(archive, f.root, captures)).toMatchObject({ indexed: 2, total: 2 })
  const [base, annotated] = await listTriage(f.root, '', 'all', scope.sort)
  f.imageVector(base.hash, 0)
  f.imageVector(annotated.hash, 6)
  const [initial] = groups()
  expect(initial.members.map((r) => r.filename)).toEqual(['base.png', 'annotated.png'])

  f.imageVector(annotated.hash, 5)
  expect(recordTriageKeeper(f.root, scope, initial.token, base.hash)).toEqual({ status: 'stale' })
  expect(decisions()).toEqual([])
  expect(recordTriageKeeper(f.root, scope, groups()[0].token, base.hash)).toEqual({ status: 'recorded' })
  expect(await inState('selected')).toEqual(['base.png'])
  expect(await inState('undecided')).toEqual(['annotated.png'])
  expect(await triageCounts(f.root)).toEqual({ undecided: 1, selected: 1, included: 0, excluded: 0, total: 2 })
  expect(decisions()).toMatchObject([{ hash: base.hash, state: 'selected', well_id: null }])

  expect(await setTriageDecision(archive, f.root, captures, annotated.hash, 'exclude')).toEqual({ state: 'excluded' })
  const prior = decisions()
  const excluded = prior.find((row) => row.hash === annotated.hash)
  expect(excluded).toMatchObject({ state: 'excluded', well_id: null })
  const [beforeRefresh] = groups()
  expect(beforeRefresh.members.map((r) => r.filename)).toEqual(['base.png', 'annotated.png'])

  await addCapture('retake.png', 65)
  expect(await scanTriageSource(archive, f.root, captures)).toMatchObject({ indexed: 1, total: 3 })
  const undecided = await listTriage(f.root, '', 'undecided', scope.sort)
  expect(undecided.map((r) => r.filename)).toEqual(['retake.png'])
  const [retake] = undecided
  f.imageVector(retake.hash, 4)
  f.imageVector(annotated.hash, 90)
  expect(groups().map((g) => g.members.map((r) => r.filename))).toEqual([['base.png', 'retake.png']])
  expect(recordTriageKeeper(f.root, scope, beforeRefresh.token, base.hash)).toEqual({ status: 'stale' })
  expect(await inState('undecided')).toEqual(['retake.png'])
  expect(await inState('excluded')).toEqual(['annotated.png'])
  expect(decisions()).toEqual(prior)

  expect(recordTriageKeeper(f.root, scope, groups()[0].token, base.hash)).toEqual({ status: 'recorded' })
  expect(await inState('selected')).toEqual(['base.png'])
  expect(await inState('undecided')).toEqual(['retake.png'])
  expect(await triageCounts(f.root)).toEqual({ undecided: 1, selected: 1, included: 0, excluded: 1, total: 3 })
  expect(decisions()).toEqual(prior)

  expect(await importSelectedTriage(archive, f.root, captures)).toEqual({ imported: 1, skipped: 0, gated: 0 })
  expect(await inState('included')).toEqual(['base.png'])
  expect(await inState('undecided')).toEqual(['retake.png'])
  expect(await inState('excluded')).toEqual(['annotated.png'])
  expect(await triageCounts(f.root)).toEqual({ undecided: 1, selected: 0, included: 1, excluded: 1, total: 3 })
  const imported = decisions()
  const kept = imported.find((row) => row.hash === base.hash)
  expect(imported).toHaveLength(2)
  expect(imported.find((row) => row.hash === annotated.hash)).toEqual(excluded)
  expect(kept).toMatchObject({ state: 'included', well_id: expect.any(String) })
  expect(await searchWell(f.root, '')).toMatchObject([{ id: kept?.well_id, source: 'screenshot' }])
  expect(readdirSync(join(f.root, 'images')).length).toBe(2) // one well copy and its sidecar
  expect(readdirSync(captures).sort()).toEqual([...originals.keys()].sort())
  for (const [filename, bytes] of originals) expect(readFileSync(join(captures, filename))).toEqual(bytes)
})
