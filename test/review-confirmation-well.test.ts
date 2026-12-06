import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { ReviewService } from '../src/main/review/service'
import { SorterStore } from '../src/main/sorter/store'
import { getTriageDecision, putTriageDecision } from '../src/main/triage'
import { ensureTriage } from '../src/main/triage-store'

const roots: string[] = []
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

const hash = 'invented'
const at = '2026-10-20T12:00:00.000Z'
async function seedWell(answered = true) {
  const root = mkdtempSync(join(tmpdir(), 'sw-review-confirmation-'))
  roots.push(root)
  await ensureTriage(root)
  const sorter = new SorterStore(root)
  try {
    sorter.writeProposals([{ hash, proposal: 'doubtful', confidence: 0.6, pKeep: 0.5, reason: 'Fixture', rule: null }], 'fixture', null)
    if (answered) sorter.setAnswer(hash, { answer: 'throwaway', answeredAt: at, picture: 'missing' })
  } finally {
    sorter.close()
  }
  if (answered) await putTriageDecision(root, hash, { state: 'excluded', decidedAt: at, wellId: null })
  return root
}

it.each(['Empty Bin', 'rescue blind answers'] as const)('refuses %s in another well with the same saved rows', async action => {
  const earlier = await seedWell()
  const replacement = await seedWell()
  let current = earlier
  const svc = new ReviewService({
    wellRoot: () => current, archiveRoot: () => current, sourceRoot: () => null,
    thumbUrl: () => null, now: () => Date.parse('2026-12-02T10:00:00.000Z')
  })
  let token: string
  if (action === 'Empty Bin') {
    const { bin } = await svc.piles()
    expect(bin.total).toBe(1)
    token = bin.token!
  } else {
    const found = await svc.blindAnswers()
    expect(found.thrownAway).toBe(1)
    token = found.token
  }

  current = replacement
  const outcome = action === 'Empty Bin' ? await svc.emptyBin(token) : await svc.rescueBlind(token)
  expect(outcome.ok).toBe(false)
  expect(await getTriageDecision(replacement, hash)).toMatchObject({ state: 'excluded', decidedAt: at })
  expect(await getTriageDecision(earlier, hash)).toMatchObject({ state: 'excluded', decidedAt: at })
})

it('requires a new confirmation after replacing the well at the same path', async () => {
  const first = await seedWell()
  const other = await seedWell()
  const parked = first + '-parked'
  roots.push(parked)
  const svc = new ReviewService({
    wellRoot: () => first, archiveRoot: () => first, sourceRoot: () => null,
    thumbUrl: () => null, now: () => Date.parse('2026-12-02T10:00:00.000Z')
  })
  const before = (await svc.piles()).bin
  expect(before.total).toBe(1)

  renameSync(first, parked)
  renameSync(other, first)
  expect(await svc.emptyBin(before.token!)).toMatchObject({ ok: false, emptied: 0 })
  expect(await getTriageDecision(first, hash)).toMatchObject({ state: 'excluded', decidedAt: at })

  const after = (await svc.piles()).bin
  expect(after.total).toBe(1)
  expect(after.token).not.toBe(before.token)
  expect(await svc.emptyBin(after.token!)).toMatchObject({ ok: true, emptied: 1 })
  expect(await getTriageDecision(first, hash)).toMatchObject({ state: 'emptied' })
  expect(await getTriageDecision(parked, hash)).toMatchObject({ state: 'excluded', decidedAt: at })
})

it.each(['Empty Bin', 'rescue blind answers'] as const)('valid %s expires only the active well’s Undo for the same hash', async action => {
  const first = await seedWell(false)
  const other = await seedWell(false)
  let current = first
  let now = Date.parse(at)
  const svc = new ReviewService({
    wellRoot: () => current, archiveRoot: () => current, sourceRoot: () => null,
    thumbUrl: () => null, now: () => now
  })
  const previous = await svc.act(hash, 'throwaway')
  expect(previous.ok).toBe(true)

  current = other
  expect((await svc.act(hash, 'throwaway')).ok).toBe(true)
  now = Date.parse('2026-12-02T10:00:00.000Z')
  expect((await svc.overview()).canUndo).toBe(true)
  const outcome = action === 'Empty Bin'
    ? await svc.emptyBin((await svc.piles()).bin.token!)
    : await svc.rescueBlind((await svc.blindAnswers()).token)
  expect(outcome.ok).toBe(true)
  const otherAfter = await getTriageDecision(other, hash)
  if (action === 'Empty Bin') expect(otherAfter).toMatchObject({ state: 'emptied' })
  else expect(otherAfter).toBeNull()
  expect((await svc.overview()).canUndo).toBe(false)

  current = first
  expect((await svc.overview()).canUndo).toBe(true)
  expect(await svc.undo()).toMatchObject({ ok: true, undoId: previous.undoId })
  expect(await getTriageDecision(first, hash)).toBeNull()
  expect(await getTriageDecision(other, hash)).toEqual(otherAfter)
})
