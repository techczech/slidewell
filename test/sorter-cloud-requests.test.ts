import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildLunaRequest, estimateCost, isScreenshotFile, LUNA, LUNA_SCHEMA, LunaResponseError, parseLunaResponse, planChunks, selectForCloud, type CloudCandidate, type LunaItem, LUNA_INSTRUCTIONS } from '../src/main/sorter/cloud/luna'
import { buildHaikuRequest, estimateHaikuCost, HAIKU, HAIKU_TOOL_NAME, haikuHeaders, parseHaikuResponse } from '../src/main/sorter/cloud/haiku'

describe('sorter-cloud-luna', () => {
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(__dirname, 'fixtures', 'luna', name), 'utf8'))

const img = { mime: 'image/jpeg', base64: 'AAAA' }
const item = (hash: string, proposal: LunaItem['proposal'], app = '', windowTitle = ''): LunaItem => ({ hash, proposal, app, windowTitle, image: img })
const cand = (hash: string, proposal: CloudCandidate['proposal'], takenAt = '', filename = `CleanShot 2026-10-01 at 10.00.00 from Test App with ${hash}.png`): CloudCandidate => ({ hash, proposal, path: `/pics/${hash}.png`, filename, app: '', windowTitle: '', takenAt })

type Part = { type: string; text?: string; image_url?: string; detail?: string }
const parts = (body: Record<string, unknown>): Part[] => (body.input as Array<{ content: Part[] }>)[0].content

describe('request builder: only doubtful screenshots are sent', () => {
  it('drops keep and throwaway proposals and sends one picture per doubtful one', () => {
    const req = buildLunaRequest([item('hk', 'keep'), item('hd1', 'doubtful'), item('ht', 'throwaway'), item('hd2', 'doubtful')])
    const images = parts(req.body).filter((p) => p.type === 'input_image')
    expect(images).toHaveLength(2)
    expect([...req.ids.values()]).toEqual(['hd1', 'hd2'])
    expect([...req.ids.keys()]).toEqual(['s1', 's2'])
  })

  it('sends nothing when nothing is doubtful', () => {
    const req = buildLunaRequest([item('hk', 'keep'), item('ht', 'throwaway')])
    expect(req.ids.size).toBe(0)
    expect(parts(req.body).filter((p) => p.type === 'input_image')).toHaveLength(0)
  })

  it('planChunks and selectForCloud keep only doubtful ones too', () => {
    const mixed = [cand('a', 'keep'), cand('b', 'doubtful', '2026-10-01T09:00:00'), cand('c', 'throwaway'), cand('d', 'doubtful', '2026-10-02T09:00:00')]
    expect(planChunks(mixed, 15).flat().map((c) => c.hash)).toEqual(['b', 'd'])
    expect(selectForCloud(mixed, 10).map((c) => c.hash)).toEqual(['d', 'b']) // newest first
    expect(selectForCloud(mixed, 1).map((c) => c.hash)).toEqual(['d']) // capped
    expect(selectForCloud(mixed, 0)).toEqual([])
  })

  it('selectForCloud keeps screenshots only: a CleanShot or macOS screenshot name', () => {
    expect(isScreenshotFile('CleanShot 2026-10-08 at 0801 from Test App with Some Window.png')).toBe(true)
    expect(isScreenshotFile('Screenshot 2026-10-08 at 10.05.01.png')).toBe(true)
    expect(isScreenshotFile('IMG_0042.jpg')).toBe(false)
    expect(isScreenshotFile('holiday photo.png')).toBe(false)
    const mixed = [cand('shot', 'doubtful', '2026-10-02T09:00:00'), cand('photo', 'doubtful', '2026-10-03T09:00:00', 'IMG_0042.jpg'), cand('blank', 'doubtful', '2026-10-04T09:00:00', '')]
    expect(selectForCloud(mixed, 10).map((c) => c.hash)).toEqual(['shot'])
  })

  it('chunks at the chunk size', () => {
    const many = Array.from({ length: 32 }, (_, i) => cand(`h${i}`, 'doubtful'))
    expect(planChunks(many, LUNA.chunkSize).map((c) => c.length)).toEqual([15, 15, 2])
  })
})

describe('request builder: the Responses API body', () => {
  const req = buildLunaRequest([item('hash-one', 'doubtful', 'Google Chrome', 'ChatGPT\nsecond line'), item('hash-two', 'doubtful')])
  const body = req.body

  it('names the model, asks for strict JSON-schema output and not to store the response', () => {
    expect(body.model).toBe('gpt-6-luna')
    expect(body.store).toBe(false)
    expect(body.text).toEqual({ format: { type: 'json_schema', name: 'screenshot_verdicts', strict: true, schema: LUNA_SCHEMA } })
    expect(typeof body.instructions).toBe('string')
    expect(body.max_output_tokens).toBeGreaterThanOrEqual(256)
  })

  it('sends each picture as a base64 data URL after a line with its short id, app and window', () => {
    const p = parts(body)
    expect(p[1]).toEqual({ type: 'input_text', text: 'id: s1 · app: Google Chrome · window: ChatGPT second line' })
    expect(p[2]).toEqual({ type: 'input_image', image_url: 'data:image/jpeg;base64,AAAA', detail: 'high' })
    expect(p[3]).toEqual({ type: 'input_text', text: 'id: s2' })
  })

  it('carries no content hash and no path', () => {
    const json = JSON.stringify(body)
    expect(json).not.toContain('hash-one')
    expect(json).not.toContain('hash-two')
    expect(json).not.toContain('/pics/')
  })
})

describe('response parser (recorded-shape fixtures)', () => {
  const ids = new Map([
    ['s1', 'h1'],
    ['s2', 'h2'],
    ['s3', 'h3'],
    ['s4', 'h4'],
    ['s5', 'h5']
  ])

  it('maps answers back to hashes, ignores ids it never asked about, lists the unanswered', () => {
    const r = parseLunaResponse(fixture('responses-completed.json'), ids)
    expect(r.answers.get('h1')).toEqual({ verdict: 'keep', confidence: 0.93, reason: 'A chart comparing model costs, useful for a slide.' })
    expect(r.answers.get('h2')?.verdict).toBe('throwaway')
    expect(r.answers.get('h4')?.verdict).toBe('unsure')
    expect(r.answers.size).toBe(4)
    expect(r.missing).toEqual(['h5'])
    expect(r.usage).toEqual({ inputTokens: 5120, outputTokens: 180 })
  })

  it('a refusal, a cut-off answer and a body with no text throw a LunaResponseError', () => {
    expect(() => parseLunaResponse(fixture('responses-refusal.json'), ids)).toThrow(LunaResponseError)
    try {
      parseLunaResponse(fixture('responses-incomplete.json'), ids)
    } catch (e) {
      expect((e as LunaResponseError).kind).toBe('incomplete')
    }
    expect(() => parseLunaResponse({ status: 'completed', output: [] }, ids)).toThrow(/no answer text/)
    expect(() => parseLunaResponse(null, ids)).toThrow(LunaResponseError)
  })

  it('skips malformed entries, clamps confidence, cleans the reason', () => {
    const text = JSON.stringify({
      items: [
        { id: 's1', verdict: 'maybe', confidence: 0.9, reason: 'bad verdict' },
        { id: 's2', verdict: 'keep', confidence: 'high', reason: 'bad confidence' },
        { id: 's3', verdict: 'throwaway', confidence: 1.7, reason: 'line one\nline two\u0007' },
        { id: 's3', verdict: 'keep', confidence: 0.2, reason: 'a second answer for s3 is ignored' }
      ]
    })
    const r = parseLunaResponse({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] }, ids)
    expect([...r.answers.keys()]).toEqual(['h3'])
    expect(r.answers.get('h3')).toEqual({ verdict: 'throwaway', confidence: 1, reason: 'line one line two' })
  })

  it('a property that is not in the schema, on the answer or on any entry, gives no decision at all', () => {
    const entry = { id: 's1', verdict: 'keep', confidence: 0.9, reason: 'A chart.' }
    for (const data of [{ items: [entry], note: 'extra' }, { items: [{ ...entry, override: true }] }, { items: [entry, { ...entry, id: 's9', extra: 1 }] }]) {
      const body = { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(data) }] }] }
      expect(() => parseLunaResponse(body, ids), JSON.stringify(data)).toThrow(/not asked for/)
    }
    const body = { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ items: [entry] }) }] }] }
    expect(parseLunaResponse(body, ids).answers.size).toBe(1)
  })
})

describe('cost estimate', () => {
  it('counts requests by chunk and tokens per picture', () => {
    const e = estimateCost(31, 15)
    expect(e.requests).toBe(3)
    expect(e.inputTokens).toBe(31 * LUNA.estimate.tokensPerImage + 3 * LUNA.estimate.tokensPerRequest)
    expect(e.outputTokens).toBe(31 * LUNA.estimate.outputTokensPerItem)
    expect(e.usd).toBeCloseTo((e.inputTokens * LUNA.estimate.usdPerMillionInput + e.outputTokens * LUNA.estimate.usdPerMillionOutput) / 1e6, 10)
    expect(estimateCost(0)).toMatchObject({ requests: 0, usd: 0 })
    // gpt-6-luna list prices per million tokens (short context), checked 2026-10-11
    expect(LUNA.estimate).toMatchObject({ usdPerMillionInput: 0.1, usdPerMillionCachedInput: 0.01, usdPerMillionOutput: 0.5 })
  })
})
})

describe('sorter-cloud-haiku', () => {
// The Haiku provider module (ticket 16), pure part: what one Messages API request holds and how the
// answer is read. Synthetic bodies only (fixtures/haiku); nothing here makes a request.

const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(__dirname, 'fixtures', 'haiku', name), 'utf8'))

const img = { mime: 'image/jpeg', base64: 'AAAA' }
const item = (hash: string, proposal: LunaItem['proposal'], app = '', windowTitle = ''): LunaItem => ({ hash, proposal, app, windowTitle, image: img })
const ids = new Map([
  ['s1', 'hash-one'],
  ['s2', 'hash-two'],
  ['s3', 'hash-three']
])

type Part = { type: string; text?: string; source?: { type: string; media_type: string; data: string } }
const parts = (body: Record<string, unknown>): Part[] => (body.messages as Array<{ role: string; content: Part[] }>)[0].content
/** A well-formed reply whose tool input is `input`. */
const reply = (input: unknown, patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'message',
  role: 'assistant',
  model: 'claude-haiku-5-5',
  content: [{ type: 'tool_use', id: 'toolu_synthetic', name: HAIKU_TOOL_NAME, input }],
  stop_reason: 'tool_use',
  usage: { input_tokens: 10, output_tokens: 5 },
  ...patch
})
const ok = (id: string, patch: Record<string, unknown> = {}): Record<string, unknown> => ({ id, verdict: 'keep', confidence: 0.9, reason: 'A chart.', ...patch })

describe('Haiku request: the Messages API body', () => {
  const req = buildHaikuRequest([item('hash-one', 'doubtful', 'Test Browser', 'A page\nsecond line'), item('hash-keep', 'keep'), item('hash-two', 'doubtful')])
  const body = req.body

  it('goes to the Messages endpoint with the key in x-api-key and the API version header', () => {
    expect(HAIKU.endpoint).toBe('https://api.anthropic.com/v1/messages')
    expect(haikuHeaders('sk-ant-api03-SYNTHETIC')).toEqual({ 'Content-Type': 'application/json', 'x-api-key': 'sk-ant-api03-SYNTHETIC', 'anthropic-version': '2023-06-01' })
    expect(JSON.stringify(body)).not.toContain('sk-ant') // the key is a header, never part of the body
  })

  it('names the model, gives a token limit and forces the one answer tool with Luna’s answer schema', () => {
    expect(body.model).toBe('claude-haiku-5-5')
    expect(body.max_tokens).toBeGreaterThanOrEqual(512)
    expect(body.tools).toEqual([{ name: 'screenshot_verdicts', description: expect.any(String), input_schema: LUNA_SCHEMA }])
    expect(body.tool_choice).toEqual({ type: 'tool', name: 'screenshot_verdicts' })
  })

  it('carries the same instructions as Luna, and the same id, app and window lines', () => {
    expect(body.system).toBe(LUNA_INSTRUCTIONS)
    const texts = parts(body).filter((p) => p.type === 'text').map((p) => p.text)
    const lunaTexts = ((buildLunaRequest([item('hash-one', 'doubtful', 'Test Browser', 'A page\nsecond line'), item('hash-two', 'doubtful')]).body.input as Array<{ content: Array<{ type: string; text?: string }> }>)[0].content)
      .filter((p) => p.type === 'input_text')
      .map((p) => p.text)
    expect(texts).toEqual(lunaTexts)
    expect(texts).toEqual(['2 screenshots follow, each after its id.', 'id: s1 · app: Test Browser · window: A page second line', 'id: s2'])
  })

  it('sends each doubtful picture as a base64 image block, and nothing that is not doubtful', () => {
    const images = parts(body).filter((p) => p.type === 'image')
    expect(images).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } }
    ])
    expect([...req.ids.entries()]).toEqual([
      ['s1', 'hash-one'],
      ['s2', 'hash-two']
    ])
  })

  it('never sends a content hash, and sends nothing when nothing is doubtful', () => {
    expect(JSON.stringify(body)).not.toMatch(/hash-(one|two|keep)/)
    const none = buildHaikuRequest([item('hk', 'keep'), item('ht', 'throwaway')])
    expect(none.ids.size).toBe(0)
    expect(parts(none.body).filter((p) => p.type === 'image')).toHaveLength(0)
  })

  it('shrinks to the same long edge as Luna and asks in the same chunk size', () => {
    expect(HAIKU.longEdge).toBe(LUNA.longEdge)
    expect(HAIKU.chunkSize).toBe(LUNA.chunkSize)
  })
})

describe('Haiku answer: read strictly', () => {
  it('reads one answer per asked id from the tool call; an id that was not asked is dropped', () => {
    const p = parseHaikuResponse(fixture('messages-tool-use.json'), ids)
    expect([...p.answers.entries()]).toEqual([
      ['hash-one', { verdict: 'keep', confidence: 0.91, reason: 'A chart from a talk, worth keeping for slides.' }],
      ['hash-two', { verdict: 'throwaway', confidence: 0.96, reason: 'A Wi-Fi settings pane.' }],
      ['hash-three', { verdict: 'unsure', confidence: 0.5, reason: 'A half-loaded page.' }]
    ])
    expect(p.missing).toEqual([])
    expect(p.usage).toEqual({ inputTokens: 5312, outputTokens: 148 })
  })

  it('a refusal, a reply cut off at the token limit and an error body give no decision at all', () => {
    for (const [name, kind] of [
      ['messages-refusal.json', 'refusal'],
      ['messages-max-tokens.json', 'incomplete'],
      ['error-401.json', 'malformed']
    ] as const) {
      const e = (() => {
        try {
          parseHaikuResponse(fixture(name), ids)
          return null
        } catch (x) {
          return x
        }
      })()
      expect(e, name).toBeInstanceOf(LunaResponseError)
      expect((e as LunaResponseError).kind, name).toBe(kind)
    }
  })

  it('anything that is not exactly one call of the answer tool gives no decision', () => {
    const bad: unknown[] = [
      null,
      'a string',
      [],
      {},
      reply({ items: [ok('s1')] }, { type: 'error' }),
      reply({ items: [ok('s1')] }, { role: 'user' }),
      reply({ items: [ok('s1')] }, { stop_reason: 'pause_turn' }),
      reply({ items: [ok('s1')] }, { stop_reason: undefined }),
      reply({ items: [ok('s1')] }, { content: 'not a list' }),
      // the verdicts as prose or as JSON in a text block are not the answer tool
      reply(null, { content: [{ type: 'text', text: JSON.stringify({ items: [ok('s1')] }) }], stop_reason: 'end_turn' }),
      // another tool, or the tool called twice
      reply(null, { content: [{ type: 'tool_use', id: 't', name: 'some_other_tool', input: { items: [ok('s1')] } }] }),
      reply(null, { content: [{ type: 'tool_use', id: 't1', name: HAIKU_TOOL_NAME, input: { items: [ok('s1')] } }, { type: 'tool_use', id: 't2', name: HAIKU_TOOL_NAME, input: { items: [ok('s2')] } }] }),
      // the input is not { items: [...] }
      reply('{"items":[]}'),
      reply({ items: 'none' }),
      reply([ok('s1')]),
      reply({ verdicts: [ok('s1')] })
    ]
    for (const body of bad) expect(() => parseHaikuResponse(body, ids), JSON.stringify(body)).toThrow(LunaResponseError)
  })

  it('an entry that is not exactly right is no answer for that screenshot; nothing is repaired', () => {
    const entries: unknown[] = [
      ok('s1', { verdict: 'delete' }),
      ok('s1', { verdict: 'Keep' }),
      ok('s1', { confidence: '0.9' }),
      ok('s1', { confidence: 93 }), // a percentage is not read as 0.93, nor as 1
      ok('s1', { confidence: 1.01 }),
      ok('s1', { confidence: -0.1 }),
      ok('s1', { confidence: Number.NaN }),
      ok('s1', { confidence: null }),
      ok('s1', { reason: 7 }),
      ok('s1', { reason: undefined }),
      ok(' s1'), // the id must be the one given, exactly
      ok('S1'),
      { verdict: 'keep', confidence: 0.9, reason: 'no id' },
      'keep',
      null,
      [ok('s1')]
    ]
    for (const entry of entries) {
      const p = parseHaikuResponse(reply({ items: [entry, ok('s2')] }), ids)
      expect([...p.answers.keys()], JSON.stringify(entry)).toEqual(['hash-two'])
      expect(p.missing).toEqual(['hash-one', 'hash-three'])
    }
  })

  it('a property that is not in the schema, on the input or on any item, gives no decision at all', () => {
    const bodies: unknown[] = [
      { items: [ok('s1'), ok('s2')], note: 'extra' },
      { items: [ok('s1'), ok('s2')], verdict: 'throwaway' },
      { items: [ok('s1', { override: true }), ok('s2')] },
      { items: [ok('s1'), ok('s2', { verdict: 'throwaway', confidence: 0.99, proposal: 'throwaway' })] },
      { items: [ok('s1'), ok('s9', { extra: 1 })] }, // also on an entry whose id was never asked
      { items: [ok('s1'), { id: 's2', verdict: 'keep', confidence: 0.9, reason: 'A chart.', Verdict: 'throwaway' }] }
    ]
    for (const input of bodies) {
      let thrown: unknown = null
      try {
        parseHaikuResponse(reply(input), ids)
      } catch (e) {
        thrown = e
      }
      expect(thrown, JSON.stringify(input)).toBeInstanceOf(LunaResponseError)
      expect((thrown as LunaResponseError).kind).toBe('malformed')
    }
    // exactly the four properties, and only `items` on the input, is still read
    expect([...parseHaikuResponse(reply({ items: [ok('s1'), ok('s2')] }), ids).answers.keys()]).toEqual(['hash-one', 'hash-two'])
  })

  it('a throwaway with an out-of-range confidence can never become a confident throwaway', () => {
    const p = parseHaikuResponse(reply({ items: [{ id: 's1', verdict: 'throwaway', confidence: 97, reason: 'A settings pane.' }] }), ids)
    expect(p.answers.size).toBe(0)
  })

  it('an id answered twice is no answer for it, whichever entry was usable', () => {
    for (const pair of [
      [ok('s1'), ok('s1', { verdict: 'throwaway', confidence: 0.99 })],
      [ok('s1', { confidence: 'x' }), ok('s1')],
      [ok('s1'), ok('s1'), ok('s1')]
    ]) {
      const p = parseHaikuResponse(reply({ items: [...pair, ok('s2')] }), ids)
      expect([...p.answers.keys()]).toEqual(['hash-two'])
    }
  })

  it('a reason is one line with no control characters; missing usage is null', () => {
    const p = parseHaikuResponse(reply({ items: [ok('s1', { reason: 'line one\nline\u0000two  ' })] }, { usage: undefined }), ids)
    expect(p.answers.get('hash-one')?.reason).toBe('line one line two')
    expect(p.usage).toBeNull()
  })
})

describe('Haiku cost estimate at list price', () => {
  it('uses the list prices and stays under the 100,000-token line per request', () => {
    expect(HAIKU.estimate.usdPerMillionInput).toBe(0.1)
    expect(HAIKU.estimate.usdPerMillionOutput).toBe(0.5)
    const perRequest = HAIKU.chunkSize * HAIKU.estimate.tokensPerImage + HAIKU.estimate.tokensPerRequest
    expect(perRequest).toBeLessThan(100_000) // above it Haiku 5.5 costs five times as much
  })

  it('counts requests, tokens and dollars for a batch', () => {
    expect(estimateHaikuCost(0)).toEqual({ screenshots: 0, requests: 0, inputTokens: 0, outputTokens: 0, usd: 0 })
    const e = estimateHaikuCost(300)
    expect(e).toMatchObject({ screenshots: 300, requests: 20, inputTokens: 300 * 1600 + 20 * 850, outputTokens: 300 * 60 })
    expect(e.usd).toBeCloseTo((497_000 * 0.1 + 18_000 * 0.5) / 1_000_000, 10)
    expect(e.usd).toBeLessThan(0.1)
  })
})
})
