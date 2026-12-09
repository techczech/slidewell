import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync, constants, openSync, closeSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'

const ipc = vi.hoisted(() => new Map<string, (e: { sender: unknown }, ...args: unknown[]) => unknown>())
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, fn: (e: { sender: unknown }, ...args: unknown[]) => unknown) => void ipc.set(channel, fn) } }))
const { CloudSorter, applySettingsPatch, normaliseCloudSettings, NIGHTLY_LIMIT, PREPARED_TTL_MS, changeSettings, registerCloudIpc } = await import('../src/main/sorter/cloud/service')
const { SorterStore, CLAIM_STALE_MS } = await import('../src/main/sorter/store')
const { DEFAULT_THRESHOLDS, SORTER_VERSION } = await import('../src/main/sorter/decide')
const { LUNA } = await import('../src/main/sorter/cloud/luna')
const { readVerified, contentHash } = await import('../src/main/sorter/cloud/images')
const { makeCloudWell, readProposal, lunaStub, cloudDeps, hashOf, bytesOf, relOf, sourceOf, bothStubs, ANTHROPIC_URL, OPENAI_URL, FAKE_ANTHROPIC_KEY, FAKE_OPENAI_KEY } = await import('./sorter-cloud-fixture')

describe('sorter-cloud-safety', () => {
// The cloud step's safety rules (fix round 1 after review): consent held in main, a fixed per-night
// limit kept in the database, bytes re-verified before sending, the key redacted out of Luna's words,
// screenshots only, eligibility re-checked before each request and each proposal write, and one
// claim per screenshot across processes. Synthetic data only (sorter-cloud-fixture.ts).


const KEY = 'sk-test-FAKEKEY0123456789abcdefWXYZ'
const SCOPE = { sorterVersion: SORTER_VERSION, provider: 'openai' as const, model: LUNA.model, promptVersion: LUNA.promptVersion, throwawayAt: DEFAULT_THRESHOLDS.throwaway }

let dirs: string[] = []
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  dirs = []
})
const well = (...a: Parameters<typeof makeCloudWell>): string => {
  const w = makeCloudWell(...a)
  dirs.push(w)
  return w
}
const four = (): string =>
  well([
    { hash: 'd1', proposal: 'doubtful', window: 'keep-chart', takenAt: '2026-10-04T10:00:00' },
    { hash: 'd2', proposal: 'doubtful', window: 'toss-wifi', takenAt: '2026-10-03T10:00:00' },
    { hash: 'd3', proposal: 'doubtful', window: 'weak-picker', takenAt: '2026-10-02T10:00:00' },
    { hash: 'd4', proposal: 'doubtful', window: 'blurry', takenAt: '2026-10-01T10:00:00' }
  ])
const sql = (w: string, q: string, ...args: Array<string | number>): void => {
  const db = new DatabaseSync(join(w, 'triage.db'))
  try {
    db.prepare(q).run(...args)
  } finally {
    db.close()
  }
}
const decide = (w: string, name: string, state: string): void => sql(w, 'INSERT INTO triage_decisions (hash, state, decided_at, well_id) VALUES (?, ?, ?, NULL)', hashOf(name), state, '2026-10-10')
const allowance = (w: string, night: string): number => {
  const st = new SorterStore(w)
  try {
    return st.allowanceUsed(night)
  } finally {
    st.close()
  }
}
const sentWindows = (stub: ReturnType<typeof lunaStub>): string[] => stub.seen.flatMap((r) => r.windows)

describe('finding 1: consent lives in main', () => {
  it('off by default; saving settings with enabled records the opt-in; an old enabled flag or a cap is ignored', () => {
    expect(normaliseCloudSettings({}).enabled).toBe(false)
    const now = new Date('2026-10-11T09:00:00Z')
    const on = applySettingsPatch({}, { enabled: true, nightlyCap: 5000 }, now)
    expect(on).toEqual({ enabled: true, provider: 'openai', optedInAt: '2026-10-11T09:00:00.000Z', anthropicOptedInAt: null, batchTime: '02:00', nightly: true, secondOpinions: true })
    expect(normaliseCloudSettings(on).enabled).toBe(true)
    expect(applySettingsPatch(on, { batchTime: '03:15' }, new Date('2026-10-12T09:00:00Z'))).toEqual({ enabled: true, provider: 'openai', optedInAt: '2026-10-11T09:00:00.000Z', anthropicOptedInAt: null, batchTime: '03:15', nightly: true, secondOpinions: true }) // opt-in time kept
    // off keeps the agreement (ticket 18) and is off all the same
    const off = applySettingsPatch(on, { enabled: false }, now)
    expect(off).toMatchObject({ enabled: false, optedInAt: '2026-10-11T09:00:00.000Z' })
    expect(normaliseCloudSettings(off).enabled).toBe(false)
    expect(applySettingsPatch({}, { batchTime: '04:00' }, now).optedInAt).toBeNull() // changing the time never opts in
  })

  it('with the cloud step off, a nightly run and Sort now send nothing, even with a key', async () => {
    const w = four()
    const stub = lunaStub()
    const d = cloudDeps(w, { http: stub.http, settings: { enabled: false } })
    const svc = new CloudSorter(d)
    expect(await svc.runNightly()).toMatchObject({ skipped: 'off', asked: 0 })
    const p = await svc.prepare()
    expect(p).toMatchObject({ blocked: 'off', token: null })
    expect(await svc.send(p.token)).toMatchObject({ skipped: 'not-prepared', asked: 0 })
    expect(stub.seen).toHaveLength(0)
  })

  it('send without a prepared batch, with a wrong token, or with an expired one is refused', async () => {
    const w = four()
    const stub = lunaStub()
    let now = new Date(2026, 9, 11, 14, 0)
    const svc = new CloudSorter(cloudDeps(w, { http: stub.http, now: () => now }))
    expect(await svc.send(300)).toMatchObject({ skipped: 'not-prepared', asked: 0 }) // the old count-only call
    expect(await svc.send(undefined)).toMatchObject({ skipped: 'not-prepared' })
    const p = await svc.prepare()
    expect(await svc.send('not-the-token')).toMatchObject({ skipped: 'not-prepared' })
    now = new Date(now.getTime() + PREPARED_TTL_MS + 1000)
    expect(await svc.send(p.token)).toMatchObject({ skipped: 'not-prepared', asked: 0 })
    expect(stub.seen).toHaveLength(0)
  })

  it('send sends exactly the prepared batch, once: a screenshot that became doubtful afterwards is not in it', async () => {
    const w = well([
      { hash: 'd1', proposal: 'doubtful', window: 'keep-chart', takenAt: '2026-10-04T10:00:00' },
      { hash: 'k1', proposal: 'keep', window: 'keep-later', takenAt: '2026-10-05T10:00:00' }
    ])
    const stub = lunaStub()
    const svc = new CloudSorter(cloudDeps(w, { http: stub.http }))
    const p = await svc.prepare()
    expect(p.toSend).toBe(1)
    sql(w, "UPDATE sorter_proposals SET proposal = 'doubtful' WHERE hash = ?", hashOf('k1')) // a later local sort
    expect(await svc.send(p.token)).toMatchObject({ trigger: 'manual', asked: 1 })
    expect(sentWindows(stub)).toEqual(['keep-chart'])
    expect(await svc.send(p.token)).toMatchObject({ skipped: 'not-prepared' }) // a token is used once
    expect(stub.seen).toHaveLength(1)
  })
})

describe('finding 2: a fixed, persisted per-night limit', () => {
  it('moving the batch time after a run cannot open a second allowance that night; the next night can', async () => {
    const w = four()
    const stub = lunaStub()
    new SorterStore(w).close() // the allowance table exists
    sql(w, 'INSERT INTO sorter_cloud_allowance (night, sent) VALUES (?, ?)', '2026-10-10', NIGHTLY_LIMIT - 1)
    let now = new Date(2026, 9, 11, 2, 0)
    const d = cloudDeps(w, { http: stub.http, now: () => now })
    const settings = d.settings() // the live settings object
    d.stateBox.since = new Date(2026, 9, 10, 9, 0).toISOString()
    const svc = new CloudSorter(d)
    expect((await svc.tick())?.asked).toBe(1) // one left tonight: the newest
    expect(sentWindows(stub)).toEqual(['keep-chart'])
    expect(allowance(w, '2026-10-10')).toBe(NIGHTLY_LIMIT)
    // he moves the batch to 03:00: the slot is due again, but tonight's limit is used up
    settings.batchTime = '03:00'
    now = new Date(2026, 9, 11, 3, 0)
    expect(await svc.tick()).toMatchObject({ skipped: 'limit-reached', asked: 0 })
    // a Sort now the same morning shares the night's limit
    now = new Date(2026, 9, 11, 9, 0)
    expect(await svc.prepare()).toMatchObject({ blocked: 'limit-reached', toSend: 0, leftTonight: 0, token: null })
    expect(stub.seen).toHaveLength(1)
    // the next night has its own limit
    now = new Date(2026, 9, 12, 3, 0)
    expect((await svc.tick())?.asked).toBe(3)
    expect(allowance(w, '2026-10-11')).toBe(3)
  })

  it('a screenshot that never went into a request is given back to the night', async () => {
    const w = four()
    unlinkSync(join(sourceOf(w), relOf({ hash: 'd4', proposal: 'doubtful', window: 'blurry' })))
    writeFileSync(join(sourceOf(w), relOf({ hash: 'd4', proposal: 'doubtful', window: 'blurry' })), 'changed bytes')
    const now = new Date(2026, 9, 11, 2, 0)
    await new CloudSorter(cloudDeps(w, { http: lunaStub().http, now: () => now })).runNightly()
    expect(allowance(w, '2026-10-10')).toBe(3)
  })
})

describe('finding 3: the bytes sent are the bytes classified', () => {
  it('a screenshot replaced after it was classified is not sent and stays doubtful; the log names no file', async () => {
    const w = four()
    const rel = relOf({ hash: 'd2', proposal: 'doubtful', window: 'toss-wifi' })
    writeFileSync(join(sourceOf(w), rel), Buffer.concat([bytesOf('d2'), Buffer.from('a confidential replacement')]))
    const stub = lunaStub()
    const d = cloudDeps(w, { http: stub.http })
    const s = await new CloudSorter(d).runNightly()
    expect(sentWindows(stub).sort()).toEqual(['blurry', 'keep-chart', 'weak-picker'])
    expect(s.asked).toBe(3)
    expect(readProposal(w, 'd2')).toMatchObject({ proposal: 'doubtful', decided_by: null })
    const log = d.logs.join('\n')
    expect(log).toMatch(/1 screenshot\(s\) not sent: the file changed since it was scanned/)
    expect(log).not.toContain('toss-wifi')
    expect(log).not.toContain(sourceOf(w))
  })

  it('a screenshot whose path became a symlink is not sent, even to identical bytes', async () => {
    const w = four()
    const rel = relOf({ hash: 'd1', proposal: 'doubtful', window: 'keep-chart' })
    const elsewhere = join(w, 'elsewhere.png')
    writeFileSync(elsewhere, bytesOf('d1'))
    unlinkSync(join(sourceOf(w), rel))
    symlinkSync(elsewhere, join(sourceOf(w), rel))
    const stub = lunaStub()
    await new CloudSorter(cloudDeps(w, { http: stub.http })).runNightly()
    expect(sentWindows(stub)).not.toContain('keep-chart')
  })

  it('readVerified: regular file with the right hash only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sw-verify-'))
    dirs.push(dir)
    const f = join(dir, 'a.png')
    writeFileSync(f, 'picture bytes')
    const h = contentHash(Buffer.from('picture bytes'))
    expect(await readVerified(f, h)).toMatchObject({ ok: true })
    expect(await readVerified(f, 'aaaaaaaaaaaa')).toEqual({ ok: false, why: 'changed' })
    symlinkSync(f, join(dir, 'link.png'))
    expect(await readVerified(join(dir, 'link.png'), h)).toEqual({ ok: false, why: 'symlink' })
    mkdirSync(join(dir, 'folder.png'))
    expect(await readVerified(join(dir, 'folder.png'), h)).toEqual({ ok: false, why: 'not-a-file' })
    expect(await readVerified(join(dir, 'missing.png'), h)).toEqual({ ok: false, why: 'unreadable' })
  })
})

describe("finding 4: the key never comes back in Luna's words", () => {
  it('a reason that contains the key is stored and shown redacted', async () => {
    const w = four()
    const stub = lunaStub()
    const http: typeof stub.http = async (url, init) => {
      const res = await stub.http(url, init)
      const text = (await res.text()).split('A chart worth keeping.').join(`The screen shows the key ${KEY} and sk-other-SYNTH0123456789abc.`)
      return { status: 200, headers: res.headers, text: async () => text }
    }
    await new CloudSorter(cloudDeps(w, { http, keyValue: KEY })).runNightly()
    const db = new DatabaseSync(join(w, 'triage.db'), { readOnly: true })
    try {
      const dump = JSON.stringify([db.prepare('SELECT * FROM sorter_cloud_answers').all(), db.prepare('SELECT * FROM sorter_proposals').all()])
      expect(dump).not.toContain(KEY)
      expect(dump).not.toContain('sk-other')
      expect(dump).toContain('[key]')
    } finally {
      db.close()
    }
    expect(readProposal(w, 'd1')).toMatchObject({ proposal: 'keep', decided_by: 'luna', reason: 'The screen shows the key [key] and [key]' })
  })

  it('a key echoed at character 186 leaves no sk- text in what is stored', async () => {
    const w = four()
    const stub = lunaStub()
    const http: typeof stub.http = async (url, init) => {
      const res = await stub.http(url, init)
      const text = (await res.text()).split('A chart worth keeping.').join('x'.repeat(186) + KEY + ' then more words')
      return { status: 200, headers: res.headers, text: async () => text }
    }
    await new CloudSorter(cloudDeps(w, { http, keyValue: KEY })).runNightly()
    const db = new DatabaseSync(join(w, 'triage.db'), { readOnly: true })
    try {
      const dump = JSON.stringify([db.prepare('SELECT * FROM sorter_cloud_answers').all(), db.prepare('SELECT * FROM sorter_proposals').all()])
      expect(dump).not.toContain('sk-')
      expect(dump).toContain('x'.repeat(186) + '[key]')
    } finally {
      db.close()
    }
  })
})

describe('finding 5: screenshots only', () => {
  it('a doubtful picture whose file name is not a screenshot name never leaves the Mac', async () => {
    const w = well([
      { hash: 'shot', proposal: 'doubtful', window: 'keep-chart', takenAt: '2026-10-04T10:00:00' },
      { hash: 'photo', proposal: 'doubtful', window: 'keep-photo', filename: 'IMG_0042.jpg' },
      { hash: 'scan', proposal: 'doubtful', window: 'keep-scan', filename: 'contract scan.png' },
      { hash: 'mac', proposal: 'doubtful', window: 'keep-mac', filename: 'Screenshot 2026-10-02 at 10.05.01.png' }
    ])
    const stub = lunaStub()
    const svc = new CloudSorter(cloudDeps(w, { http: stub.http }))
    expect((await svc.prepare()).doubtful).toBe(2)
    await svc.runNightly()
    expect(stub.seen.reduce((n, r) => n + r.images, 0)).toBe(2)
    expect(sentWindows(stub)).not.toContain('keep-photo')
    expect(sentWindows(stub)).not.toContain('keep-scan')
    expect(readProposal(w, 'photo')).toMatchObject({ proposal: 'doubtful', decided_by: null })
  })
})

describe('finding 6: eligibility re-checked before each request and each proposal write', () => {
  it('a screenshot he decides while it waits in a later chunk is not sent', async () => {
    const shots = Array.from({ length: 32 }, (_, i) => ({ hash: `h${i}`, proposal: 'doubtful' as const, window: `keep-${i}`, takenAt: `2026-10-01T10:${String(59 - i).padStart(2, '0')}:00` }))
    const w = well(shots)
    const stub = lunaStub({ delayMs: 10 })
    let first = true
    const http: typeof stub.http = async (u, init) => {
      if (first) {
        first = false
        decide(w, 'h31', 'excluded') // the oldest: in the third chunk, not yet started
        sql(w, 'UPDATE sorter_proposals SET answered_at = ?, answer = ? WHERE hash = ?', '2026-10-10', 'keep', hashOf('h30'))
      }
      return stub.http(u, init)
    }
    const s = await new CloudSorter(cloudDeps(w, { http })).runNightly()
    expect(sentWindows(stub)).not.toContain('keep-31')
    expect(sentWindows(stub)).not.toContain('keep-30')
    expect(s.asked).toBe(30)
  })

  it('a Triage decision that lands during the request keeps the proposal unchanged', async () => {
    const w = four()
    const stub = lunaStub()
    const http: typeof stub.http = async (u, init) => {
      decide(w, 'd1', 'included')
      return stub.http(u, init)
    }
    const s = await new CloudSorter(cloudDeps(w, { http })).runNightly()
    expect(readProposal(w, 'd1')).toMatchObject({ proposal: 'doubtful', decided_by: null, reason: 'local reason for d1' })
    expect(s.keep).toBe(0) // not counted as Luna's call
  })
})

describe('finding 7: one claim per screenshot across processes', () => {
  it('two app processes running the nightly batch at once send each screenshot once', async () => {
    const shots = Array.from({ length: 20 }, (_, i) => ({ hash: `p${i}`, proposal: 'doubtful' as const, window: `keep-${i}` }))
    const w = well(shots)
    const stub = lunaStub({ delayMs: 20 })
    const a = new CloudSorter(cloudDeps(w, { http: stub.http }))
    const b = new CloudSorter(cloudDeps(w, { http: stub.http }))
    await Promise.all([a.runNightly(), b.runNightly()])
    const windows = sentWindows(stub)
    expect(windows).toHaveLength(20)
    expect(new Set(windows).size).toBe(20)
  })

  it('claimForCloud: a live claim blocks another run; a stale one does not; the limit holds when a request is built', () => {
    const w = four()
    const now = new Date('2026-10-11T01:00:00Z')
    const hs = ['d1', 'd2', 'd3', 'd4'].map(hashOf)
    const st = new SorterStore(w)
    try {
      expect(st.claimForCloud(hs.slice(0, 2), { ...SCOPE, night: 'n', limit: 300, runId: 'A', now }).claimed).toEqual(hs.slice(0, 2))
      expect(st.claimForCloud(hs, { ...SCOPE, night: 'n', limit: 300, runId: 'B', now }).claimed).toEqual(hs.slice(2))
      expect(st.admitForRequest(hs, { ...SCOPE, runId: 'B', night: 'n', limit: 300 })).toEqual({ admitted: hs.slice(2), overLimit: 0 }) // only B's own
      expect(st.allowanceUsed('n')).toBe(2)
      expect(st.admitForRequest(hs.slice(2), { ...SCOPE, runId: 'B', night: 'n', limit: 300 }).admitted).toEqual(hs.slice(2)) // a retry: not counted again
      expect(st.allowanceUsed('n')).toBe(2)
      const later = new Date(now.getTime() + CLAIM_STALE_MS + 1000)
      expect(st.claimForCloud(hs, { ...SCOPE, night: 'n', limit: 3, runId: 'C', now: later }).claimed).toEqual(hs.slice(0, 1)) // 2 of 3 used
      st.releaseClaims('B')
      expect(st.claimForCloud(hs, { ...SCOPE, night: 'n', limit: 3, runId: 'D', now: later }).claimed).toEqual(hs.slice(1, 2))
      expect(st.admitForRequest(hs.slice(1, 2), { ...SCOPE, runId: 'D', night: 'n', limit: 3 })).toEqual({ admitted: hs.slice(1, 2), overLimit: 0 })
      expect(st.admitForRequest(hs.slice(0, 1), { ...SCOPE, runId: 'C', night: 'n', limit: 3 })).toEqual({ admitted: [], overLimit: 1 }) // D got the last one
      expect(st.allowanceUsed('n')).toBe(3)
    } finally {
      st.close()
    }
  })
})
})

describe('sorter-cloud-consent-revocation', () => {
// The cloud step's safety rules, fix round 2 after the second review: consent confirmed by main's own
// dialog, revocation honoured before every request and retry, retries re-checked per item, the
// night's allowance counted only for what went into a request, and a FIFO refused without blocking.
// Synthetic data only (sorter-cloud-fixture.ts).

type HttpPost = import('../src/main/sorter/cloud/client').HttpPost
type StoredCloudSettings = import('../src/main/sorter/cloud/service').StoredCloudSettings

const SCOPE = { sorterVersion: SORTER_VERSION, provider: 'openai' as const, model: LUNA.model, promptVersion: LUNA.promptVersion, throwawayAt: DEFAULT_THRESHOLDS.throwaway }

let dirs: string[] = []
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  dirs = []
})
const well = (...a: Parameters<typeof makeCloudWell>): string => {
  const w = makeCloudWell(...a)
  dirs.push(w)
  return w
}
const four = (): string =>
  well([
    { hash: 'd1', proposal: 'doubtful', window: 'keep-chart', takenAt: '2026-10-04T10:00:00' },
    { hash: 'd2', proposal: 'doubtful', window: 'toss-wifi', takenAt: '2026-10-03T10:00:00' },
    { hash: 'd3', proposal: 'doubtful', window: 'weak-picker', takenAt: '2026-10-02T10:00:00' },
    { hash: 'd4', proposal: 'doubtful', window: 'blurry', takenAt: '2026-10-01T10:00:00' }
  ])
const decide = (w: string, name: string): void => {
  const db = new DatabaseSync(join(w, 'triage.db'))
  try {
    db.prepare('INSERT INTO triage_decisions (hash, state, decided_at, well_id) VALUES (?, ?, ?, NULL)').run(hashOf(name), 'excluded', '2026-10-10')
  } finally {
    db.close()
  }
}
const claimsLeft = (w: string): number => {
  const db = new DatabaseSync(join(w, 'triage.db'), { readOnly: true })
  try {
    return Number((db.prepare('SELECT COUNT(*) AS n FROM sorter_cloud_claims').get() as { n: number }).n)
  } finally {
    db.close()
  }
}
const allowance = (w: string, night: string): number => {
  const st = new SorterStore(w)
  try {
    return st.allowanceUsed(night)
  } finally {
    st.close()
  }
}
const windowsOf = (body: string): string[] =>
  (JSON.parse(body) as { input: Array<{ content: Array<{ type: string; text?: string }> }> }).input[0].content
    .filter((p) => p.type === 'input_text' && p.text?.startsWith('id: '))
    .map((p) => /window: ([^·]+)/.exec(p.text as string)?.[1].trim() ?? '')
/** A transport that answers 500 the first time, then like Luna; records every body. */
const failOnce = (): { http: HttpPost; bodies: string[] } => {
  const stub = lunaStub()
  const bodies: string[] = []
  return {
    bodies,
    http: async (u, init) => {
      bodies.push(init.body)
      if (bodies.length === 1) return { status: 500, headers: { get: () => null }, text: async () => '{}' }
      return stub.http(u, init)
    }
  }
}

describe('A: consent is confirmed by main', () => {
  it('turning the cloud step on is recorded only after main’s dialog returns OK; the dialog shows count, cost and what is sent', async () => {
    const w = four()
    let stored: StoredCloudSettings = {}
    const save = (s: StoredCloudSettings): void => void (stored = s)
    const now = (): Date => new Date('2026-10-11T09:00:00Z')

    const declined = cloudDeps(w, { confirmAnswer: false })
    await changeSettings(new CloudSorter(declined), { enabled: true, batchTime: '03:00' }, () => stored, save, now)
    expect(normaliseCloudSettings(stored).enabled).toBe(false)
    expect(stored.batchTime).toBe('03:00') // the rest of the change still applies
    expect(declined.prompts).toHaveLength(1)
    const p = declined.prompts[0]
    expect(p).toMatchObject({ kind: 'turn-on', count: 4 })
    expect(p.detail).toMatch(/4 doubtful screenshots are waiting now/)
    expect(p.detail).toMatch(/Estimated cost: (about \$|under \$)/)
    expect(p.detail).toMatch(/OpenAI \(gpt-6-luna\) receives the picture, resized to 1456 pixels/)
    expect(p.detail).toMatch(/app name and window title/)

    const confirmed = cloudDeps(w)
    await changeSettings(new CloudSorter(confirmed), { enabled: true }, () => stored, save, now)
    expect(stored.optedInAt).toBe('2026-10-11T09:00:00.000Z')
    await changeSettings(new CloudSorter(confirmed), { enabled: true }, () => stored, save, now) // already on: no second dialog
    expect(confirmed.prompts).toHaveLength(1)
  })

  it('a Sort now send goes only after main’s dialog returns OK; the nightly run needs only the recorded opt-in', async () => {
    const w = four()
    const stub = lunaStub()
    const declined = cloudDeps(w, { http: stub.http, confirmAnswer: false })
    const svc = new CloudSorter(declined)
    const p = await svc.prepare()
    expect(await svc.send(p.token)).toMatchObject({ skipped: 'not-confirmed', asked: 0 })
    expect(declined.prompts.map((x) => [x.kind, x.count])).toEqual([['send', 4]])
    expect(declined.prompts[0].detail).toMatch(/Estimated cost: .*app name and window title/s)
    expect(stub.seen).toHaveLength(0)
    expect(claimsLeft(w)).toBe(0)

    const ok = cloudDeps(w, { http: stub.http })
    const svc2 = new CloudSorter(ok)
    expect(await svc2.send((await svc2.prepare()).token)).toMatchObject({ trigger: 'manual', asked: 4 })
    expect(ok.prompts).toHaveLength(1)

    const w2 = four()
    const nightly = cloudDeps(w2, { http: lunaStub().http, confirmAnswer: false })
    expect(await new CloudSorter(nightly).runNightly()).toMatchObject({ asked: 4 })
    expect(nightly.prompts).toHaveLength(0)
  })
})

describe('B: revocation stops the run before the next request or retry', () => {
  it('turning asking Luna off mid-batch: no request starts afterwards, the run stops, claims go', async () => {
    const shots = Array.from({ length: 32 }, (_, i) => ({ hash: `h${i}`, proposal: 'doubtful' as const, window: `keep-${i}`, takenAt: `2026-10-01T10:${String(59 - i).padStart(2, '0')}:00` }))
    const w = well(shots)
    const stub = lunaStub({ delayMs: 20 })
    const d = cloudDeps(w)
    const settings = d.settings()
    let afterOff = 0
    d.http = async (u, init) => {
      if (!settings.enabled) afterOff++
      const r = await stub.http(u, init)
      settings.enabled = false // he unticks "Ask Luna" while the first request is out
      return r
    }
    const s = await new CloudSorter(d).runNightly()
    expect(afterOff).toBe(0)
    expect(stub.seen.length).toBeLessThan(3) // 32 items are three requests; the third never went
    expect(s.skipped).toBe('off')
    expect(s.message).toMatch(/asking Luna was turned off/)
    expect(claimsLeft(w)).toBe(0)
  })

  it('removing the key during a retry’s wait: the retry is not made', async () => {
    const w = four()
    const t = failOnce()
    let key: string | null = 'sk-test-FAKEKEY0123456789abcdefWXYZ'
    const d = cloudDeps(w, {
      http: t.http,
      key: { get: () => key, has: () => Boolean(key), encryptionAvailable: () => true },
      sleep: async () => void (key = null)
    })
    const s = await new CloudSorter(d).runNightly()
    expect(t.bodies).toHaveLength(1)
    expect(s.skipped).toBe('no-key')
    expect(claimsLeft(w)).toBe(0)
  })
})

describe('C: a retry re-checks eligibility per item', () => {
  it('an item he decides during the backoff is dropped from the retry', async () => {
    const w = four()
    const t = failOnce()
    const d = cloudDeps(w, { http: t.http, sleep: async () => decide(w, 'd1') })
    await new CloudSorter(d).runNightly()
    expect(t.bodies).toHaveLength(2)
    expect(windowsOf(t.bodies[0])).toContain('keep-chart')
    expect(windowsOf(t.bodies[1]).sort()).toEqual(['blurry', 'toss-wifi', 'weak-picker'])
  })

  it('when none is left, the retry is skipped', async () => {
    const w = four()
    const t = failOnce()
    const d = cloudDeps(w, { http: t.http, sleep: async () => ['d1', 'd2', 'd3', 'd4'].forEach((n) => decide(w, n)) })
    const s = await new CloudSorter(d).runNightly()
    expect(t.bodies).toHaveLength(1)
    expect(s.answered).toBe(0)
    expect(d.logs.join('\n')).toMatch(/retry 1 not made: nothing in it is still waiting for Luna/)
  })
})

describe('D: the allowance counts only what went into a request', () => {
  it('a crash after the claim with zero requests leaves the night’s allowance intact after restart', () => {
    const w = four()
    const now = new Date('2026-10-11T01:00:00Z')
    const before = new SorterStore(w)
    expect(before.claimForCloud([hashOf('d1')], { ...SCOPE, night: 'n', limit: 1, runId: 'crashed', now }).claimed).toEqual([hashOf('d1')])
    before.close() // the process dies here: no request, no release
    const after = new SorterStore(w) // restart
    try {
      expect(after.allowanceUsed('n')).toBe(0)
      expect(after.claimForCloud([hashOf('d2')], { ...SCOPE, night: 'n', limit: 1, runId: 'next', now }).claimed).toEqual([hashOf('d2')])
      expect(after.admitForRequest([hashOf('d2')], { ...SCOPE, runId: 'next', night: 'n', limit: 1 })).toEqual({ admitted: [hashOf('d2')], overLimit: 0 })
      expect(after.allowanceUsed('n')).toBe(1)
    } finally {
      after.close()
    }
  })

  it('a run whose requests all fail before upload uses none of the allowance; a sent one uses it once, retries included', async () => {
    const w = four()
    const now = new Date(2026, 9, 11, 2, 0)
    const none = cloudDeps(w, { now: () => now, shrink: async () => Promise.reject(new Error('cannot shrink')) })
    await new CloudSorter(none).runNightly()
    expect(allowance(w, '2026-10-10')).toBe(0)
    const t = failOnce()
    await new CloudSorter(cloudDeps(w, { http: t.http, now: () => now })).runNightly()
    expect(t.bodies).toHaveLength(2)
    expect(allowance(w, '2026-10-10')).toBe(4)
  })
})

describe('F: a run is bound to the key it started with', () => {
  const OLD = 'sk-test-SYNTHOLD0123456789abcdefWXYZ'
  const NEW = 'sk-proj-SYNTHNEW9876543210zyxwvuQRST'
  const shots32 = (): string =>
    well(Array.from({ length: 32 }, (_, i) => ({ hash: `h${i}`, proposal: 'doubtful' as const, window: `keep-${i}`, takenAt: `2026-10-01T10:${String(59 - i).padStart(2, '0')}:00` })))

  it('replacing the key during a retry’s wait: no further request, the run ends revoked', async () => {
    const w = four()
    const t = failOnce()
    let key: string | null = OLD
    const d = cloudDeps(w, {
      http: t.http,
      key: { get: () => key, has: () => Boolean(key), encryptionAvailable: () => true },
      sleep: async () => void (key = NEW) // removed and a new one saved before the backoff ends
    })
    const s = await new CloudSorter(d).runNightly()
    expect(t.bodies).toHaveLength(1)
    expect(s.skipped).toBe('revoked')
    expect(s.message).toMatch(/the OpenAI key was changed/)
    expect(claimsLeft(w)).toBe(0)
  })

  for (const [channel, after, skipped] of [
    ['cloud:set-key', NEW, 'revoked'],
    ['cloud:clear-key', null, 'no-key']
  ] as const) {
    it(`${channel} while a request is out stops the run at once: no further request, claims go, skipped ${skipped}`, async () => {
      const w = shots32()
      const stub = lunaStub({ delayMs: 20 })
      let key: string | null = OLD
      const d = cloudDeps(w, { key: { get: () => key, has: () => Boolean(key), encryptionAvailable: () => true } })
      const svc = new CloudSorter(d)
      ipc.clear()
      registerCloudIpc(
        svc,
        { openai: { set: (k) => ((key = String(k)), { ok: true, saved: true }) }, anthropic: { set: () => ({ ok: false, saved: false }) } },
        (s) => void ('keyEnc' in s && (key = null)), // a key is removed by the settings write that withdraws the agreement
        () => ({}),
        () => true
      )
      let calls = 0
      d.http = async (u, init) => {
        calls++
        if (calls === 1) await ipc.get(channel)!({ sender: null }, 'openai', after) // he changes the OpenAI key while the first request is out
        const r = await stub.http(u, init)
        if (init.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' }) // as net.fetch does
        return r
      }
      const s = await svc.runNightly()
      expect(calls).toBeLessThanOrEqual(2) // the two already started together (concurrency 2); the third never went
      expect(s.skipped).toBe(skipped)
      expect(s.answered).toBe(0) // the aborted requests' answers are not stored
      expect(claimsLeft(w)).toBe(0)
    })
  }

  it('a reason carrying a key glued to a word is stored redacted, against the run’s key and the current one', async () => {
    const w = four()
    const stub = lunaStub()
    let key: string | null = OLD
    const http: HttpPost = async (url, init) => {
      const res = await stub.http(url, init)
      key = NEW // the stored key changes under the run without the change being signalled
      const text = (await res.text()).split('A chart worth keeping.').join(`echo${NEW} and echosk-proj-SYNTHOTHER0123456789 and x${OLD}`)
      return { status: 200, headers: res.headers, text: async () => text }
    }
    await new CloudSorter(cloudDeps(w, { http, key: { get: () => key, has: () => Boolean(key), encryptionAvailable: () => true } })).runNightly()
    const db = new DatabaseSync(join(w, 'triage.db'), { readOnly: true })
    try {
      const dump = JSON.stringify([db.prepare('SELECT * FROM sorter_cloud_answers').all(), db.prepare('SELECT * FROM sorter_proposals').all()])
      expect(dump).not.toContain('SYNTHNEW')
      expect(dump).not.toContain('SYNTHOTHER')
      expect(dump).not.toContain('SYNTHOLD')
      expect(dump).toContain('echo[key]')
    } finally {
      db.close()
    }
  })
})

describe('E: readVerified never blocks on a FIFO', () => {
  it('a FIFO with no writer is refused promptly as not a file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sw-fifo-'))
    dirs.push(dir)
    const fifo = join(dir, 'CleanShot 2026-10-01 at 10.00.00 from Test App with pipe.png')
    execFileSync('mkfifo', [fifo])
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<'blocked'>((r) => (timer = setTimeout(() => r('blocked'), 1500)))
    const result = await Promise.race([readVerified(fifo, 'aaaaaaaaaaaa'), timeout])
    clearTimeout(timer)
    if (result === 'blocked') {
      // free the blocked open() (a writer arrives) so the worker thread does not hang the test run
      closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK))
    }
    expect(result).toEqual({ ok: false, why: 'not-a-file' })
  })
})
})

describe('sorter-cloud-provider-consent', () => {
// Two providers for the cloud step (ticket 16), the consent rules: opting in to one provider is not
// consent to the other; a prepared batch and a running batch are bound to the provider they started
// with; a key is saved only for the provider the call names. Fake transport only; synthetic data.

type StoredCloudSettings = import('../src/main/sorter/cloud/service').StoredCloudSettings
type CloudSettings = import('../src/main/sorter/cloud/service').CloudSettings
type CloudDeps = import('../src/main/sorter/cloud/service').CloudDeps

let dirs: string[] = []
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  dirs = []
})
const well = (...a: Parameters<typeof makeCloudWell>): string => {
  const w = makeCloudWell(...a)
  dirs.push(w)
  return w
}
const four = (): string =>
  well([
    { hash: 'd1', proposal: 'doubtful', window: 'keep-chart', takenAt: '2026-10-04T10:00:00' },
    { hash: 'd2', proposal: 'doubtful', window: 'toss-wifi', takenAt: '2026-10-03T10:00:00' },
    { hash: 'd3', proposal: 'doubtful', window: 'weak-picker', takenAt: '2026-10-02T10:00:00' },
    { hash: 'd4', proposal: 'doubtful', window: 'blurry', takenAt: '2026-10-01T10:00:00' }
  ])
const many = (n: number): string => well(Array.from({ length: n }, (_, i) => ({ hash: `h${i}`, proposal: 'doubtful' as const, window: `keep-${i}`, takenAt: `2026-10-01T10:${String(59 - i).padStart(2, '0')}:00` })))
const claimsLeft = (w: string): number => {
  const db = new DatabaseSync(join(w, 'triage.db'), { readOnly: true })
  try {
    return Number((db.prepare('SELECT COUNT(*) AS n FROM sorter_cloud_claims').get() as { n: number }).n)
  } finally {
    db.close()
  }
}
const allowance = (w: string, night: string): number => {
  const st = new SorterStore(w)
  try {
    return st.allowanceUsed(night)
  } finally {
    st.close()
  }
}
const T1 = '2026-10-11T09:00:00.000Z'
const T2 = '2026-10-11T10:00:00.000Z'

/**
 * A service whose settings are the stored ones, as in the app: config (the box) → normaliseCloudSettings.
 * `change` is the settings IPC path (changeSettings); `answers` are what main's dialog returns, in order.
 */
function app(w: string, stored: StoredCloudSettings, extra: Parameters<typeof cloudDeps>[1] = {}, answers: boolean[] = []) {
  const box = { stored }
  const d = cloudDeps(w, extra)
  const deps = d as CloudDeps
  deps.settings = (): CloudSettings => normaliseCloudSettings(box.stored)
  deps.confirm = async (p) => {
    d.prompts.push(p)
    return answers.length ? (answers.shift() as boolean) : true
  }
  const svc = new CloudSorter(d)
  let clock = T1
  const change = (patch: unknown): Promise<void> => changeSettings(svc, patch, () => box.stored, (s) => void (box.stored = s), () => new Date(clock))
  return { svc, d, box, change, at: (t: string) => void (clock = t) }
}

describe('consent is per provider', () => {
  it('turning on with Haiku selected asks about Anthropic and records an opt-in to Anthropic only', async () => {
    const w = four()
    const a = app(w, { provider: 'anthropic' })
    await a.change({ enabled: true })
    expect(a.d.prompts).toHaveLength(1)
    expect(a.d.prompts[0]).toMatchObject({ kind: 'turn-on', provider: 'anthropic', count: 4, message: 'Turn on asking Haiku?' })
    expect(a.d.prompts[0].detail).toMatch(/Anthropic \(claude-haiku-5-5\) receives the picture.*app name and window title/s)
    expect(a.box.stored).toEqual({ enabled: true, provider: 'anthropic', optedInAt: null, anthropicOptedInAt: T1, batchTime: '02:00', nightly: true, secondOpinions: true })
    expect(normaliseCloudSettings(a.box.stored)).toMatchObject({ enabled: true, provider: 'anthropic' })
  })

  it('an opt-in to OpenAI is not an opt-in to Anthropic: choosing Haiku while on raises its own dialog; declined, nothing changes and nothing goes to Anthropic', async () => {
    const w = four()
    const net = bothStubs()
    const a = app(w, { provider: 'openai', optedInAt: T1 }, { http: net.http }, [false])
    await a.change({ provider: 'anthropic' })
    expect(a.d.prompts).toHaveLength(1)
    expect(a.d.prompts[0]).toMatchObject({ kind: 'turn-on', provider: 'anthropic', message: 'Ask Haiku instead of Luna?' })
    expect(a.d.prompts[0].detail).toMatch(/the screenshots go to Anthropic instead; this is a separate agreement/)
    expect(a.d.prompts[0].detail).toMatch(/Anthropic \(claude-haiku-5-5\) receives the picture, resized to 1456 pixels on its long edge, with the app name and window title/)
    expect(a.box.stored).toEqual({ enabled: true, provider: 'openai', optedInAt: T1, anthropicOptedInAt: null, batchTime: '02:00', nightly: true, secondOpinions: true })
    // still Luna, still on: the next run goes to OpenAI and nowhere else
    expect(await a.svc.runNightly()).toMatchObject({ provider: 'openai', asked: 4 })
    expect(new Set(net.urls)).toEqual(new Set([OPENAI_URL]))
  })

  it('confirmed, the switch records Anthropic’s own opt-in with its own time and keeps OpenAI’s; the next run asks Haiku', async () => {
    const w = four()
    const net = bothStubs()
    const a = app(w, { provider: 'openai', optedInAt: T1, batchTime: '03:00' }, { http: net.http })
    a.at(T2)
    await a.change({ provider: 'anthropic' })
    expect(a.d.prompts.map((p) => [p.kind, p.provider])).toEqual([['turn-on', 'anthropic']])
    expect(a.box.stored).toEqual({ enabled: true, provider: 'anthropic', optedInAt: T1, anthropicOptedInAt: T2, batchTime: '03:00', nightly: true, secondOpinions: true })
    expect(await a.svc.runNightly()).toMatchObject({ provider: 'anthropic', asked: 4 })
    expect(new Set(net.urls)).toEqual(new Set([ANTHROPIC_URL]))
    // back to Luna: he agreed to OpenAI before and has not turned it off, so no second dialog
    await a.change({ provider: 'openai' })
    expect(a.d.prompts).toHaveLength(1)
    expect(normaliseCloudSettings(a.box.stored)).toMatchObject({ enabled: true, provider: 'openai' })
  })

  it('while off, a provider can be chosen without a dialog and stays off; turning on then asks for that provider', async () => {
    const w = four()
    const net = bothStubs()
    const a = app(w, {}, { http: net.http }, [false, true])
    await a.change({ provider: 'anthropic' })
    expect(a.d.prompts).toHaveLength(0)
    expect(normaliseCloudSettings(a.box.stored)).toEqual({ enabled: false, batchTime: '02:00', provider: 'anthropic', nightly: true, secondOpinions: true, agreedAt: { openai: null, anthropic: null } })
    expect(await a.svc.runNightly()).toMatchObject({ skipped: 'off', asked: 0 })
    expect(await a.svc.prepare()).toMatchObject({ blocked: 'off', token: null })
    await a.change({ enabled: true }) // declined
    expect(normaliseCloudSettings(a.box.stored).enabled).toBe(false)
    await a.change({ enabled: true }) // confirmed
    expect(a.d.prompts.map((p) => p.provider)).toEqual(['anthropic', 'anthropic'])
    expect(a.box.stored).toMatchObject({ provider: 'anthropic', optedInAt: null, anthropicOptedInAt: T1 })
    expect(net.urls).toEqual([]) // nothing was sent by any of this
  })

  it('one patch that turns on and chooses a provider asks once, for that provider; declined, neither happens but the batch time still applies', async () => {
    const w = four()
    const a = app(w, {}, {}, [false, true])
    await a.change({ enabled: true, provider: 'anthropic', batchTime: '04:30' })
    expect(a.box.stored).toEqual({ enabled: false, provider: 'openai', optedInAt: null, anthropicOptedInAt: null, batchTime: '04:30', nightly: true, secondOpinions: true })
    await a.change({ enabled: true, provider: 'anthropic' })
    expect(a.d.prompts.map((p) => [p.provider, p.message])).toEqual([
      ['anthropic', 'Turn on asking Haiku?'],
      ['anthropic', 'Turn on asking Haiku?']
    ])
    expect(a.box.stored).toEqual({ enabled: true, provider: 'anthropic', optedInAt: null, anthropicOptedInAt: T1, batchTime: '04:30', nightly: true, secondOpinions: true })
  })

  it('turning off keeps the provider and both agreements (ticket 18); it is off all the same, and a provider he never agreed to still needs its dialog', async () => {
    const w = four()
    const net = bothStubs()
    const a = app(w, { provider: 'anthropic', anthropicOptedInAt: T1 }, { http: net.http })
    await a.change({ enabled: false })
    expect(a.box.stored).toEqual({ enabled: false, provider: 'anthropic', optedInAt: null, anthropicOptedInAt: T1, batchTime: '02:00', nightly: true, secondOpinions: true })
    expect(normaliseCloudSettings(a.box.stored)).toMatchObject({ enabled: false, provider: 'anthropic', agreedAt: { openai: null, anthropic: T1 } })
    // the agreement is kept, and it is not a licence to send while off
    expect(await a.svc.prepare()).toMatchObject({ blocked: 'off', token: null })
    expect(await a.svc.runNightly()).toMatchObject({ skipped: 'off', asked: 0 })
    expect(await a.svc.tick()).toBeNull()
    expect(net.urls).toEqual([])
    // Luna was never agreed to: selecting it while off raises nothing, turning on raises its own dialog
    await a.change({ provider: 'openai' })
    expect(normaliseCloudSettings(a.box.stored)).toMatchObject({ enabled: false, provider: 'openai' })
    expect(a.d.prompts).toHaveLength(0)
    a.at(T2)
    await a.change({ enabled: true })
    expect(a.d.prompts.map((p) => p.provider)).toEqual(['openai'])
    expect(a.box.stored).toMatchObject({ enabled: true, provider: 'openai', optedInAt: T2, anthropicOptedInAt: T1 })
  })

  it('the stored settings alone can never opt in to a provider by selecting it', () => {
    const now = new Date(T2)
    const onLuna: StoredCloudSettings = { provider: 'openai', optedInAt: T1 }
    // selecting Haiku without enabled: true leaves Anthropic not opted in, so off
    const switched = applySettingsPatch(onLuna, { provider: 'anthropic' }, now)
    expect(switched).toEqual({ enabled: false, provider: 'anthropic', optedInAt: T1, anthropicOptedInAt: null, batchTime: '02:00', nightly: true, secondOpinions: true })
    expect(normaliseCloudSettings(switched).enabled).toBe(false)
    // enabled: true opts in to the provider the patch leaves selected, and to no other
    expect(applySettingsPatch({}, { provider: 'anthropic', enabled: true }, now)).toMatchObject({ optedInAt: null, anthropicOptedInAt: T2 })
    expect(applySettingsPatch({ provider: 'anthropic' }, { enabled: true }, now)).toMatchObject({ optedInAt: null, anthropicOptedInAt: T2 })
    expect(applySettingsPatch({}, { enabled: true }, now)).toMatchObject({ optedInAt: T2, anthropicOptedInAt: null })
    // an unknown provider, or opt-in times passed in the patch, are not read
    expect(applySettingsPatch(onLuna, { provider: 'google', anthropicOptedInAt: T1, optedIn: { anthropic: T1 } }, now)).toEqual({ enabled: true, provider: 'openai', optedInAt: T1, anthropicOptedInAt: null, batchTime: '02:00', nightly: true, secondOpinions: true })
    expect(applySettingsPatch({ anthropicOptedInAt: 'yes', provider: 'anthropic' } as never, {}, now).anthropicOptedInAt).toBeNull()
  })

  it('a renderer patch cannot smuggle an opt-in: the dialog decides, and it names the provider the opt-in is recorded for', async () => {
    const w = four()
    const a = app(w, { provider: 'openai', optedInAt: T1 }, {}, [false])
    await a.change({ provider: 'anthropic', enabled: true, anthropicOptedInAt: T1 })
    expect(a.d.prompts.map((p) => p.provider)).toEqual(['anthropic'])
    expect(a.box.stored).toEqual({ enabled: true, provider: 'openai', optedInAt: T1, anthropicOptedInAt: null, batchTime: '02:00', nightly: true, secondOpinions: true })
  })

  it('if the stored provider changes while the dialog is open, the opt-in still goes to the provider the dialog named', async () => {
    const w = four()
    const a = app(w, { provider: 'openai', optedInAt: T1 })
    const deps = a.d as CloudDeps
    deps.confirm = async (p) => {
      a.d.prompts.push(p)
      a.box.stored = { ...a.box.stored, provider: 'openai', optedInAt: null } // turned off elsewhere meanwhile
      return true
    }
    await a.change({ provider: 'anthropic' })
    expect(a.d.prompts[0].provider).toBe('anthropic')
    expect(a.box.stored).toEqual({ enabled: true, provider: 'anthropic', optedInAt: null, anthropicOptedInAt: T1, batchTime: '02:00', nightly: true, secondOpinions: true })
  })
})

describe('a prepared batch is bound to the provider it was prepared for', () => {
  it('prepared for Luna, then Haiku is chosen (with its own consent): the old token sends nothing to anyone', async () => {
    const w = four()
    const net = bothStubs()
    const a = app(w, { provider: 'openai', optedInAt: T1 }, { http: net.http })
    const p = await a.svc.prepare()
    expect(p).toMatchObject({ provider: 'openai', toSend: 4, blocked: null })
    await a.change({ provider: 'anthropic' }) // confirmed in main's dialog
    expect(normaliseCloudSettings(a.box.stored)).toMatchObject({ enabled: true, provider: 'anthropic' })
    const s = await a.svc.send(p.token)
    expect(s).toMatchObject({ skipped: 'not-prepared', asked: 0 })
    expect(net.urls).toEqual([])
    expect(a.d.prompts.map((x) => x.kind)).toEqual(['turn-on']) // no send dialog was even raised
    expect(claimsLeft(w)).toBe(0)
    expect(allowance(w, '2026-10-10')).toBe(0)
    // and it stays unusable after switching back
    await a.change({ provider: 'openai' })
    expect(await a.svc.send(p.token)).toMatchObject({ skipped: 'not-prepared', asked: 0 })
    expect(net.urls).toEqual([])
  })

  it('switching away and back between prepare and send still invalidates the batch', async () => {
    const w = four()
    const net = bothStubs()
    const a = app(w, { provider: 'openai', optedInAt: T1, anthropicOptedInAt: T1 }, { http: net.http })
    const p = await a.svc.prepare()
    await a.change({ provider: 'anthropic' })
    await a.change({ provider: 'openai' }) // Luna is selected again, as when the batch was prepared
    expect(await a.svc.send(p.token)).toMatchObject({ skipped: 'not-prepared', asked: 0 })
    expect(net.urls).toEqual([])
    expect(a.d.prompts).toHaveLength(0)
    // a fresh prepare gives a fresh token that works
    const again = await a.svc.prepare()
    expect(again.token).not.toBe(p.token)
    expect(await a.svc.send(again.token)).toMatchObject({ provider: 'openai', asked: 4 })
  })

  it('the send itself checks the provider, even when the change was not signalled to the service', async () => {
    const w = four()
    const net = bothStubs()
    const a = app(w, { provider: 'openai', optedInAt: T1, anthropicOptedInAt: T1 }, { http: net.http })
    const p = await a.svc.prepare()
    a.box.stored = { ...a.box.stored, provider: 'anthropic' } // config changed underneath; providerChanged() was never called
    const s = await a.svc.send(p.token)
    expect(s).toMatchObject({ skipped: 'not-prepared', asked: 0 })
    expect(s.message).toMatch(/prepared for Luna, and another provider is selected now/)
    expect(net.urls).toEqual([])
    expect(a.d.prompts).toHaveLength(0)
    a.box.stored = { ...a.box.stored, provider: 'openai' }
    expect(await a.svc.send(p.token)).toMatchObject({ skipped: 'not-prepared' }) // the token was used up by the refusal
    expect(net.urls).toEqual([])
  })

  it('a provider change while main’s send dialog is open: the confirmation does not carry over, nothing is sent', async () => {
    const w = four()
    const net = bothStubs()
    const a = app(w, { provider: 'openai', optedInAt: T1, anthropicOptedInAt: T1 }, { http: net.http })
    const deps = a.d as CloudDeps
    const p = await a.svc.prepare()
    deps.confirm = async (prompt) => {
      a.d.prompts.push(prompt)
      a.box.stored = { ...a.box.stored, provider: 'anthropic' } // chosen while the dialog that names OpenAI is open
      return true
    }
    const s = await a.svc.send(p.token)
    expect(a.d.prompts.map((x) => [x.kind, x.provider])).toEqual([['send', 'openai']])
    expect(s).toMatchObject({ provider: 'openai', skipped: 'provider-changed', asked: 0 })
    expect(net.urls).toEqual([])
    expect(claimsLeft(w)).toBe(0)
  })

  it('switching away and back while main’s send dialog is open: the confirmation no longer counts, nothing is sent and none of tonight’s allowance is used', async () => {
    const w = four()
    const net = bothStubs()
    const a = app(w, { provider: 'openai', optedInAt: T1, anthropicOptedInAt: T1 }, { http: net.http })
    const deps = a.d as CloudDeps
    const p = await a.svc.prepare()
    deps.confirm = async (prompt) => {
      a.d.prompts.push(prompt)
      await a.change({ provider: 'anthropic' }) // through Settings, while the dialog that names OpenAI is open
      await a.change({ provider: 'openai' }) // and back: Luna is selected again when he confirms
      return true
    }
    const s = await a.svc.send(p.token)
    expect(normaliseCloudSettings(a.box.stored)).toMatchObject({ enabled: true, provider: 'openai' })
    expect(a.d.prompts.map((x) => [x.kind, x.provider])).toEqual([['send', 'openai']])
    expect(s).toMatchObject({ provider: 'openai', skipped: 'provider-changed', asked: 0, answered: 0 })
    expect(net.urls).toEqual([])
    expect(claimsLeft(w)).toBe(0)
    expect(allowance(w, '2026-10-10')).toBe(0)
    expect(a.svc.busy()).toBe(false)
    // the old token is used up; a fresh prepare and an undisturbed dialog send as usual
    expect(await a.svc.send(p.token)).toMatchObject({ skipped: 'not-prepared', asked: 0 })
    deps.confirm = async () => true
    const again = await a.svc.prepare()
    expect(await a.svc.send(again.token)).toMatchObject({ provider: 'openai', asked: 4 })
    expect(new Set(net.urls)).toEqual(new Set([OPENAI_URL]))
  })

  it('the key removed and the same key saved again while main’s send dialog is open: nothing is sent', async () => {
    const w = four()
    const net = bothStubs()
    const a = app(w, { provider: 'openai', optedInAt: T1 }, { http: net.http })
    const deps = a.d as CloudDeps
    const p = await a.svc.prepare()
    deps.confirm = async () => {
      a.svc.keyChanged('anthropic', 'saved') // the other provider's key does not concern this send
      a.svc.keyChanged('openai', 'cleared') // what the key IPC signals; the fake store still returns the same key afterwards
      a.svc.keyChanged('openai', 'saved')
      return true
    }
    const s = await a.svc.send(p.token)
    expect(s).toMatchObject({ provider: 'openai', skipped: 'revoked', asked: 0 })
    expect(net.urls).toEqual([])
    expect(claimsLeft(w)).toBe(0)
    expect(allowance(w, '2026-10-10')).toBe(0)
  })

  it('a change to the other provider’s key while main’s send dialog is open does not stop the send', async () => {
    const w = four()
    const net = bothStubs()
    const a = app(w, { provider: 'openai', optedInAt: T1 }, { http: net.http })
    const deps = a.d as CloudDeps
    const p = await a.svc.prepare()
    deps.confirm = async () => {
      a.svc.keyChanged('anthropic', 'saved')
      return true
    }
    expect(await a.svc.send(p.token)).toMatchObject({ provider: 'openai', asked: 4 })
    expect(new Set(net.urls)).toEqual(new Set([OPENAI_URL]))
  })

  it('a batch prepared for Haiku and sent with Haiku still selected goes to Anthropic, after main’s dialog names Anthropic', async () => {
    const w = four()
    const net = bothStubs()
    const a = app(w, { provider: 'anthropic', anthropicOptedInAt: T1 }, { http: net.http })
    const p = await a.svc.prepare()
    const s = await a.svc.send(p.token)
    expect(s).toMatchObject({ trigger: 'manual', provider: 'anthropic', asked: 4, answered: 4 })
    expect(a.d.prompts.map((x) => [x.kind, x.provider, x.message])).toEqual([['send', 'anthropic', 'Send 4 screenshots to Haiku?']])
    expect(new Set(net.urls)).toEqual(new Set([ANTHROPIC_URL]))
    expect(readProposal(w, 'd1')).toMatchObject({ proposal: 'keep', decided_by: 'haiku', decided_model: 'claude-haiku-5-5' })
  })
})

describe('a running batch is bound to the provider it started with', () => {
  it('the provider is changed while the first request is out: no request goes to the new provider, none further to the old, claims go', async () => {
    const w = many(32)
    const net = bothStubs({ delayMs: 20 })
    const a = app(w, { provider: 'openai', optedInAt: T1, anthropicOptedInAt: T1 })
    const deps = a.d as CloudDeps
    let calls = 0
    deps.http = async (u, init) => {
      calls++
      if (calls === 1) await a.change({ provider: 'anthropic' }) // already opted in to both: no dialog, takes effect at once
      const r = await net.http(u, init)
      if (init.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' }) // as net.fetch does
      return r
    }
    const s = await a.svc.runNightly()
    expect(s).toMatchObject({ provider: 'openai', skipped: 'provider-changed', answered: 0 })
    expect(s.message).toMatch(/another provider was selected in Settings\. Nothing more goes to OpenAI from this run/)
    expect(calls).toBeLessThanOrEqual(2) // the two already started together; the third never went
    expect(net.urls.every((u) => u === OPENAI_URL)).toBe(true)
    expect(net.haiku.seen).toHaveLength(0)
    expect(claimsLeft(w)).toBe(0)
  })

  it('the stored provider changes during a retry’s wait, unsignalled: the retry is not made', async () => {
    const w = four()
    const net = bothStubs()
    const a = app(w, { provider: 'anthropic', optedInAt: T1, anthropicOptedInAt: T1 })
    const deps = a.d as CloudDeps
    const urls: string[] = []
    deps.http = async (u, init) => {
      urls.push(u)
      if (urls.length === 1) return { status: 500, headers: { get: () => null }, text: async () => '{}' }
      return net.http(u, init)
    }
    deps.sleep = async () => void (a.box.stored = { ...a.box.stored, provider: 'openai' })
    const s = await a.svc.runNightly()
    expect(urls).toEqual([ANTHROPIC_URL])
    expect(s).toMatchObject({ provider: 'anthropic', skipped: 'provider-changed' })
    expect(claimsLeft(w)).toBe(0)
  })

  it('saving or removing the other provider’s key does not stop a run; this provider’s key does', async () => {
    for (const [changed, expected] of [
      ['anthropic', null],
      ['openai', 'revoked']
    ] as const) {
      const w = many(32)
      const net = bothStubs({ delayMs: 10 })
      const d = cloudDeps(w)
      const svc = new CloudSorter(d)
      let calls = 0
      d.http = async (u, init) => {
        calls++
        if (calls === 1) svc.keyChanged(changed, 'saved')
        const r = await net.http(u, init)
        if (init.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
        return r
      }
      const s = await svc.runNightly()
      expect(s.skipped).toBe(expected)
      if (!expected) expect(s).toMatchObject({ asked: 32, answered: 32 })
      else expect(calls).toBeLessThanOrEqual(2)
    }
  })
})

describe('the key IPC names its provider', () => {
  const setUp = (w: string) => {
    const saved: Record<'openai' | 'anthropic', string | null> = { openai: null, anthropic: null }
    const d = cloudDeps(w, {
      key: { get: () => saved.openai, has: () => Boolean(saved.openai), encryptionAvailable: () => true },
      anthropicKey: { get: () => saved.anthropic, has: () => Boolean(saved.anthropic), encryptionAvailable: () => true }
    })
    const svc = new CloudSorter(d)
    ipc.clear()
    const store = (id: 'openai' | 'anthropic') => ({ set: (k: unknown) => ((saved[id] = String(k)), { ok: true, saved: true }), clear: () => void (saved[id] = null) })
    // a key is removed by the settings write that withdraws the agreement (settings.ts removeKey)
    const save = (s: Record<string, unknown>): void => {
      if ('keyEnc' in s) saved.openai = null
      if ('anthropicKeyEnc' in s) saved.anthropic = null
    }
    registerCloudIpc(svc, { openai: store('openai'), anthropic: store('anthropic') }, save, () => ({}), () => true)
    const call = (channel: string, ...args: unknown[]): Promise<any> => Promise.resolve(ipc.get(channel)!({ sender: null }, ...args)) // eslint-disable-line @typescript-eslint/no-explicit-any
    return { saved, call }
  }

  it('a key is saved and removed for the named provider only; switching provider keeps both keys', async () => {
    const { saved, call } = setUp(four())
    expect(await call('cloud:set-key', 'anthropic', FAKE_ANTHROPIC_KEY)).toMatchObject({ ok: true, saved: true })
    expect(saved).toEqual({ openai: null, anthropic: FAKE_ANTHROPIC_KEY })
    await call('cloud:set-key', 'openai', FAKE_OPENAI_KEY)
    expect(saved).toEqual({ openai: FAKE_OPENAI_KEY, anthropic: FAKE_ANTHROPIC_KEY })
    await call('cloud:set-settings', { provider: 'anthropic' })
    await call('cloud:set-settings', { provider: 'openai' })
    expect(saved).toEqual({ openai: FAKE_OPENAI_KEY, anthropic: FAKE_ANTHROPIC_KEY })
    await call('cloud:clear-key', 'openai')
    expect(saved).toEqual({ openai: null, anthropic: FAKE_ANTHROPIC_KEY })
  })

  it('without a provider, or with an unknown one, no key is saved or removed anywhere', async () => {
    const { saved, call } = setUp(four())
    await call('cloud:set-key', 'anthropic', FAKE_ANTHROPIC_KEY)
    for (const bad of [undefined, null, '', 'google', FAKE_OPENAI_KEY, { id: 'openai' }]) {
      expect(await call('cloud:set-key', bad, FAKE_OPENAI_KEY)).toMatchObject({ ok: false, saved: false })
      await call('cloud:clear-key', bad)
    }
    expect(await call('cloud:set-key', FAKE_OPENAI_KEY)).toMatchObject({ ok: false, saved: false }) // the old one-argument call
    expect(saved).toEqual({ openai: null, anthropic: FAKE_ANTHROPIC_KEY })
  })

  it('nothing the IPC returns carries a key', async () => {
    const { call } = setUp(four())
    const out = [
      await call('cloud:set-key', 'anthropic', FAKE_ANTHROPIC_KEY),
      await call('cloud:set-key', 'openai', FAKE_OPENAI_KEY),
      await call('cloud:status'),
      await call('cloud:set-settings', { provider: 'anthropic' }),
      await call('cloud:prepare'),
      await call('cloud:clear-key', 'openai')
    ]
    expect(JSON.stringify(out)).not.toMatch(/sk-|FAKEKEY/)
    expect(out[2].providers.map((p: { id: string; hasKey: boolean }) => [p.id, p.hasKey])).toEqual([
      ['openai', true],
      ['anthropic', true]
    ])
  })
})
})
