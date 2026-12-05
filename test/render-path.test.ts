import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, renameSync, utimesSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { deckDetail, renderPath, slideImages, slideStructure } from '../src/main/archive'
import { archiveRenders } from '../src/main/picture-search/sources'

// Fixture archive laid out the way ppt-archive's tools/renders writes it:
// extracted/<id>/renders/slide_NNNN.webp (NNNN = 1-based page) + renders.json (slide_order → page).
let root: string
const renders = (id: string): string => join(root, 'extracted', id, 'renders')

function deck(id: string, orders: number[], manifest: boolean): void {
  mkdirSync(renders(id), { recursive: true })
  orders.forEach((_, i) => writeFileSync(join(renders(id), `slide_${String(i + 1).padStart(4, '0')}.webp`), ''))
  if (manifest) {
    const entries = orders.map((order, i) => ({ slide_order: order, page: i + 1, render: `renders/slide_${String(i + 1).padStart(4, '0')}.webp` }))
    writeFileSync(join(root, 'extracted', id, 'renders.json'), JSON.stringify({ presentation_id: id, renders: entries }))
  }
  const slides = orders.map((order) => ({ order, title: `slide with order ${order}` }))
  writeFileSync(join(root, 'extracted', id, 'presentation.json'), JSON.stringify({ sections: [{ slides }] }))
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'sw-render-'))
  deck('one-based', [1, 2, 3], true) // the extractor's normal numbering
  deck('no-manifest', [1, 2, 3], false) // renders present, renders.json missing
  deck('zero-based', [0, 1, 2], true) // a few older extractions number from 0
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('renderPath', () => {
  it('slide order N (numbered from 1) → its own render, slide_000N.webp', () => {
    expect(renderPath(root, 'one-based', 1)).toBe(join(renders('one-based'), 'slide_0001.webp'))
    expect(renderPath(root, 'one-based', 2)).toBe(join(renders('one-based'), 'slide_0002.webp'))
  })
  it('the last slide has a render (not "no render")', () => {
    expect(renderPath(root, 'one-based', 3)).toBe(join(renders('one-based'), 'slide_0003.webp'))
  })
  it('without renders.json, uses the extractor convention page == slide order', () => {
    expect(renderPath(root, 'no-manifest', 1)).toBe(join(renders('no-manifest'), 'slide_0001.webp'))
    expect(renderPath(root, 'no-manifest', 3)).toBe(join(renders('no-manifest'), 'slide_0003.webp'))
  })
  it('a zero-based deck follows its manifest (order 0 → page 1)', () => {
    expect(renderPath(root, 'zero-based', 0)).toBe(join(renders('zero-based'), 'slide_0001.webp'))
    expect(renderPath(root, 'zero-based', 2)).toBe(join(renders('zero-based'), 'slide_0003.webp'))
  })
  it('reads a replaced render manifest even when it retains the earlier modification time', () => {
    const id = 'render-rebuild'
    deck(id, [0, 1], true)
    const file = join(root, 'extracted', id, 'renders.json')
    const time = new Date('2026-10-08T12:00:00Z')
    utimesSync(file, time, time)
    expect(renderPath(root, id, 0)).toBe(join(renders(id), 'slide_0001.webp'))

    const stage = join(root, 'extracted', id, 'renders-staged.json')
    writeFileSync(stage, JSON.stringify({ renders: [
      null,
      { slide_order: 0, render: 'renders/slide_0002.webp' },
      { slide_order: 1, render: null },
    ] }))
    utimesSync(stage, time, time)
    renameSync(stage, file)
    expect(renderPath(root, id, 0)).toBe(join(renders(id), 'slide_0002.webp'))
    expect(renderPath(root, id, 1)).toBeNull()
  })

  it('null order / unknown deck → null', () => {
    expect(renderPath(root, 'one-based', null)).toBeNull()
    expect(renderPath(root, 'missing', 1)).toBeNull()
  })
})

describe('archiveRenders', () => {
  it('keeps zero-based render pairings when a manifest row is malformed', async () => {
    const id = 'partial-render-manifest'
    deck(id, [0, 1, 2], false)
    const first = join(renders(id), 'slide_0001.webp')
    const second = join(renders(id), 'slide_0002.webp')
    const third = join(renders(id), 'slide_0003.webp')
    for (const path of [first, second, third]) writeFileSync(path, 'generated render')
    writeFileSync(join(root, 'extracted', id, 'renders.json'), JSON.stringify({ renders: [
      { slide_order: 0, render: 'renders/slide_0001.webp' },
      null,
      { slide_order: 1, render: 'renders/slide_0002.webp' },
      { slide_order: 2, render: null },
    ] }))

    const items = (await archiveRenders(root)).filter((item) => item.presentationId === id)
    expect(items).toMatchObject([{ slideOrder: 0, path: first }, { slideOrder: 1, path: second }])
  })
})

describe('slideStructure', () => {
  it('keeps readable sections when an earlier saved section is malformed', () => {
    const id = 'partly-damaged'
    const extracted = join(root, 'extracted', id)
    mkdirSync(extracted, { recursive: true })
    const slide = { order: 0, title: 'Earlier numbered slide', blocks: [{ type: 'image', src: 'fixture.png' }] }
    const doc = { sections: [null, { slides: true }, 7, [], { slides: [slide] }, { slides: [] }, { title: 'Title only' }] }
    writeFileSync(join(extracted, 'presentation.json'), JSON.stringify(doc))
    writeFileSync(join(extracted, 'fixture.png'), 'generated image')

    expect(JSON.parse(slideStructure(root, id, 0) ?? '{}')).toEqual(slide)
    expect(slideImages(root, id, 0)).toEqual([{ src: 'fixture.png', absPath: join(extracted, 'fixture.png') }])
    expect(deckDetail(root, join(root, 'cache'), id)).toMatchObject({ slideCount: 1, sectionCount: 3 })
  })

  it('returns no structure or images for a missing order in a numbered deck', () => {
    const id = 'missing-numbered-slide'
    deck(id, [1, 3], false)
    writeFileSync(join(root, 'extracted', id, 'presentation.json'), JSON.stringify({ sections: [
      { slides: [{ order: 1, blocks: [{ type: 'image', src: 'another-slide.png' }] }] },
      { slides: true },
      { slides: [{ order: 3 }] },
    ] }))

    expect(slideStructure(root, id, 2)).toBeNull()
    expect(slideImages(root, id, 2)).toEqual([])
  })

  it('still selects by position in an unnumbered deck', () => {
    const id = 'unnumbered-slides'
    deck(id, [1, 2], false)
    const slides = [{ title: 'First' }, { title: 'Second' }]
    writeFileSync(join(root, 'extracted', id, 'presentation.json'), JSON.stringify({ sections: [{ slides }] }))

    expect(JSON.parse(slideStructure(root, id, 1) ?? '{}')).toEqual(slides[1])
  })

  it('returns the node whose order matches, not the next one', () => {
    expect(JSON.parse(slideStructure(root, 'one-based', 1) ?? '{}').order).toBe(1)
    expect(JSON.parse(slideStructure(root, 'zero-based', 0) ?? '{}').order).toBe(0)
  })
})
