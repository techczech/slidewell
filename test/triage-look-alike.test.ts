import sharp from 'sharp'
import { readFileSync, writeFileSync, mkdirSync, readdirSync, utimesSync } from 'node:fs'
import { expect, it, describe } from 'vitest'
import { listTriageLookAlikes, setTriageDecision, listTriage, recordTriageKeeper, importSelectedTriage, scanTriageSource, triageCounts } from '../src/main/triage'
import { triageLookAlikeFixture } from './triage-look-alike-fixture'
import { join } from 'node:path'
import { ReviewService } from '../src/main/review/service'
import { loadLabelled, SorterStore } from '../src/main/sorter/store'
import { readAppTallies } from '../src/main/triage-apps'
import { searchWell } from '../src/main/well'

describe('triage-look-alike-groups', () => {
it('groups only the bounded Triage image projection using the Search tiers and leaves both databases untouched', async () => {
  const f = await triageLookAlikeFixture()
  // A~B and B~C, but A !~ C. D/E are visually identical re-exports with different byte hashes.
  for (const [hash, angle, mtime] of [
    ['A', 0, 10], ['B', 20, 11], ['C', 40, 12], ['D', 120, 13], ['E', 120, 14],
    ['app-outside', 0, 2], ['word-outside', 0, 3], ['video', 0, 4],
    ['state-outside', 0, 5], ['past-limit', 120, 16]
  ] as const) {
    f.row(hash, mtime, {
      app: hash === 'app-outside' ? 'Safari' : 'Preview',
      words: hash === 'word-outside' ? 'invoice' : 'dashboard',
      kind: hash === 'video' ? 'video' : 'image'
    })
    f.imageVector(hash, angle)
  }
  f.row('missing-vector', 15)
  f.row('D', 12.5, { filename: 'same-bytes-at-another-path' })
  await setTriageDecision('', f.root, '', 'state-outside', 'exclude')
  await setTriageDecision('', f.root, '', 'a-previous-keeper', 'select')

  const stores = [f.file, f.pictureFile, f.pictureFile + '-wal']
  const before = stores.map((file) => readFileSync(file))
  const scope = { raw: 'dashboard', apps: [' preview '], state: 'undecided', sort: 'date-asc', limit: 7 } as const
  const groups = await listTriageLookAlikes(f.root, { ...scope, apps: [...scope.apps] })
  expect(groups.map((g) => [g.tier, g.members.map((m) => m.hash)])).toEqual([
    ['same-thing', ['A', 'B']], ['same-picture', ['D', 'E']]
  ])
  expect(await listTriageLookAlikes(f.root, { ...scope, apps: ['preview'], offset: 2, limit: 2 })).toEqual([])
  expect(await listTriageLookAlikes(f.root, { ...scope, apps: ['preview'], limit: 0 })).toEqual([])
  expect(stores.map((file) => readFileSync(file))).toEqual(before)
})
})

describe('triage-look-alike-keeper', () => {
const scope = { sort: 'date-asc' } as const

async function comparisonFixture() {
  const f = await triageLookAlikeFixture()
  const media = ['A', 'B', 'C', 'D'].map((hash, i) => {
    const path = join(f.root, hash + '.png')
    writeFileSync(path, Buffer.from([i, 45, 98]))
    f.row(hash, i, { filename: hash + '.png' })
    f.imageVector(hash, i * 4)
    return path
  })
  await setTriageDecision('', f.root, '', 'D', 'exclude')
  await setTriageDecision('', f.root, '', 'old-keeper', 'select')
  const decisions = () => f.sql((db) => db.prepare('SELECT * FROM triage_decisions ORDER BY hash').all())
  const sourceBytes = () => media.map((file) => readFileSync(file))
  const [group] = listTriageLookAlikes(f.root, scope)
  return { ...f, decisions, sourceBytes, group }
}

it('records the selected keeper and preserves existing decisions and source bytes', async () => {
  const f = await comparisonFixture()
  const decisionBytes = Buffer.from(JSON.stringify(f.decisions()))
  const files = f.sourceBytes()
  expect(recordTriageKeeper(f.root, scope, f.group.token, 'B')).toEqual({ status: 'recorded' })
  const recorded = f.decisions()
  expect(recorded.map(({ hash, state }) => [hash, state])).toEqual([
    ['B', 'selected'], ['D', 'excluded'], ['old-keeper', 'selected']
  ])
  expect(Buffer.from(JSON.stringify(recorded.slice(1)))).toEqual(decisionBytes)
  expect(f.sourceBytes()).toEqual(files)
})

it('leaves alternatives undecided in Triage, Review, sorter training and app tallies', async () => {
  const f = await comparisonFixture()
  const alternatives = ['A', 'C']
  const sorter = new SorterStore(f.root)
  try {
    sorter.writeProposals(['A', 'B', 'C', 'D'].map((hash) => ({
      hash, proposal: 'doubtful', confidence: 0.5, pKeep: 0.5, reason: 'fixture', rule: null
    })), 'fixture', null)
  } finally {
    sorter.close()
  }
  const review = new ReviewService({
    wellRoot: () => f.root, archiveRoot: () => f.root, sourceRoot: () => f.root, thumbUrl: (path) => path
  })

  expect(recordTriageKeeper(f.root, scope, f.group.token, 'B')).toEqual({ status: 'recorded' })
  expect(f.decisions().filter(({ hash }) => alternatives.includes(String(hash)))).toEqual([])
  expect((await listTriage(f.root, '', 'undecided', scope.sort)).map(({ hash }) => hash)).toEqual(alternatives)
  expect(await review.piles()).toMatchObject({
    needALook: 2, kept: { total: 1, items: [{ hash: 'B' }] },
    throwaway: { total: 1, items: [{ hash: 'D' }] }, bin: { total: 0 }
  })
  expect(loadLabelled(f.root).map(({ hash, truth }) => [hash, truth])).toEqual([['D', 'throwaway']])
  expect(readAppTallies(f.root)).toMatchObject([
    { app: 'Preview', kept: 1, thrownAway: 1, rows: { undecided: 2, selected: 1, included: 0, excluded: 1 } }
  ])
})

it.each(['later human decision', 'missing member', 'keeper insert fails'] as const)(
  'writes nothing when a checked choice cannot finish (%s)',
  async (change) => {
    const f = await comparisonFixture()
    if (change === 'later human decision') {
      // Even a newly made decision that agrees with the requested outcome invalidates the snapshot.
      await setTriageDecision('', f.root, '', 'A', 'exclude')
    } else if (change === 'missing member') {
      f.sql((db) => db.prepare('DELETE FROM triage_fts WHERE hash = ?').run('C'))
    } else {
      f.sql((db) => db.exec(`
        CREATE TRIGGER fail_keeper_choice AFTER INSERT ON triage_decisions
        WHEN NEW.hash = 'B'
        BEGIN SELECT RAISE(FAIL, 'keeper write failed'); END
      `))
    }
    const before = readFileSync(f.file)
    const files = f.sourceBytes()
    const choose = () => recordTriageKeeper(f.root, scope, f.group.token, 'B')
    if (change === 'keeper insert fails') expect(choose).toThrow('keeper write failed')
    else expect(choose()).toEqual({ status: 'stale' })
    expect(readFileSync(f.file)).toEqual(before)
    expect(f.sourceBytes()).toEqual(files)
  }
)

it('refuses a group choice whose requested role would reverse an existing choice', async () => {
  const f = await comparisonFixture()
  const before = readFileSync(f.file)
  expect(recordTriageKeeper(f.root, scope, f.group.token, 'D')).toEqual({ status: 'conflict' })
  expect(readFileSync(f.file)).toEqual(before)
})
})

describe('triage-look-alike-refresh', () => {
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
})
