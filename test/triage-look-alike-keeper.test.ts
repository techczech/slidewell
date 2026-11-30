import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { listTriageLookAlikes, recordTriageKeeper, setTriageDecision } from '../src/main/triage'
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

it('records select and exclude together and preserves existing decisions and source bytes', async () => {
  const f = await comparisonFixture()
  const decisionBytes = Buffer.from(JSON.stringify(f.decisions()))
  const files = f.sourceBytes()
  expect(recordTriageKeeper(f.root, scope, f.group.token, 'B')).toEqual({ status: 'recorded' })
  const recorded = f.decisions()
  expect(recorded.map(({ hash, state }) => [hash, state])).toEqual([
    ['A', 'excluded'], ['B', 'selected'], ['C', 'excluded'], ['D', 'excluded'], ['old-keeper', 'selected']
  ])
  expect(new Set(recorded.slice(0, 3).map((r) => r.decided_at)).size).toBe(1)
  expect(Buffer.from(JSON.stringify(recorded.slice(3)))).toEqual(decisionBytes)
  expect(f.sourceBytes()).toEqual(files)
})

it.each(['later human decision', 'missing member', 'second insert fails'] as const)(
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
        CREATE TRIGGER fail_second_choice BEFORE INSERT ON triage_decisions
        WHEN NEW.hash = 'B' AND EXISTS (SELECT 1 FROM triage_decisions WHERE hash = 'A')
        BEGIN SELECT RAISE(ABORT, 'second write failed'); END
      `))
    }
    const before = readFileSync(f.file)
    const files = f.sourceBytes()
    const choose = () => recordTriageKeeper(f.root, scope, f.group.token, 'B')
    if (change === 'second insert fails') expect(choose).toThrow('second write failed')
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
