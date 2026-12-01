import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { listTriageLookAlikes, setTriageDecision } from '../src/main/triage'
import { triageLookAlikeFixture } from './triage-look-alike-fixture'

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
