import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ReviewService } from '../src/main/review/service'
import { loadLabelled, SorterStore } from '../src/main/sorter/store'
import { listTriage, listTriageLookAlikes, recordTriageKeeper, setTriageDecision } from '../src/main/triage'
import { readAppTallies } from '../src/main/triage-apps'
import { triageLookAlikeFixture } from './triage-look-alike-fixture'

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
