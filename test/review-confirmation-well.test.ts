import { mkdtempSync, rmSync } from 'node:fs'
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
async function seedWell() {
  const root = mkdtempSync(join(tmpdir(), 'sw-review-confirmation-'))
  roots.push(root)
  await ensureTriage(root)
  const sorter = new SorterStore(root)
  try {
    sorter.writeProposals([{ hash, proposal: 'doubtful', confidence: 0.6, pKeep: 0.5, reason: 'Fixture', rule: null }], 'fixture', null)
    sorter.setAnswer(hash, { answer: 'throwaway', answeredAt: at, picture: 'missing' })
  } finally {
    sorter.close()
  }
  await putTriageDecision(root, hash, { state: 'excluded', decidedAt: at, wellId: null })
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
