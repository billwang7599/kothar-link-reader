import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExtensionRun } from '@kothar/extension-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { failureText, type ReadError } from './honest.ts'
import { createLinkReader } from './index.ts'
import { readLink, type Deps } from './reader.ts'
import { pathsOf } from './tools.ts'

const LINK = 'https://news.example.com/tide'
const ALL = { transcribe: true, pictures: true }
let root: string
let dir: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'link-reader-store-'))
  dir = join(root, 'space', 'link-reader')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const page = (text: string) => new Response(`${text} — long enough for a page with something to read on it.`, { headers: { 'content-type': 'text/plain' } })
const offline = async () => {
  throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
}
const nothingRuns: ExtensionRun = async () => ({ code: 1, stdout: '', stderr: '' })
const deps = (fetch: Deps['fetch'], more: Partial<Deps> = {}): Deps => ({ run: nothingRuns, fetch, paths: pathsOf(join(root, 'ext')), dir, transcribeOn: true, ...more })
const at = (iso: string) => ({ now: () => new Date(iso) })
const failure = (read: Promise<unknown>) => read.then(() => expect.unreachable('the read should fail'), (error: unknown) => error as ReadError)
const folders = () => readdirSync(dir)
const saved = () => readFileSync(join(dir, folders()[0]!, 'read.md'), 'utf8')

describe('reading a link again', () => {
  it('replaces the copy saved before, and leaves nothing else behind', async () => {
    await readLink(LINK, ALL, deps(async () => page('First')))
    await readLink(LINK, ALL, deps(async () => page('Second')))
    expect(folders()).toHaveLength(1)
    expect(saved()).toMatch(/Second/)
  })

  it('offline keeps the copy saved before, and says it failed and how old that copy is', async () => {
    await readLink(LINK, ALL, deps(async () => page('First'), at('2026-12-20T14:03:09Z')))
    const error = await failure(readLink(LINK, ALL, deps(offline)))
    expect(folders()).toHaveLength(1)
    expect(saved()).toMatch(/First/)
    expect(error).toMatchObject({ kind: 'not-found', saved: { readAt: '2026-12-20T14:03:09.000Z' } })
    const text = failureText(LINK, error)
    expect(text).toMatch(/^Couldn't read https:\/\/news\.example\.com\/tide\nNot found: /)
    expect(text).toContain(`An older copy of this link, read on 2026-12-20 14:03 UTC, is still saved in ${join(dir, folders()[0]!, 'read.md')}.`)
  })

  it('dates a copy an older Link Reader saved by its file', async () => {
    const post = await readLink(LINK, ALL, deps(async () => page('First')))
    const folder = join(dir, post.id)
    writeFileSync(join(folder, 'read.json'), JSON.stringify(post))
    utimesSync(join(folder, 'read.md'), new Date('2026-12-01T08:00:00Z'), new Date('2026-12-01T08:00:00Z'))
    expect((await failure(readLink(LINK, ALL, deps(offline)))).saved?.readAt).toBe('2026-12-01T08:00:00.000Z')
  })

  it('a failed first read keeps nothing and mentions no copy', async () => {
    const error = await failure(readLink(LINK, ALL, deps(offline)))
    expect(error.saved).toBeUndefined()
    expect(failureText(LINK, error)).not.toMatch(/older copy/)
    expect(folders()).toEqual([])
  })

  it("pictures are named where they end up, not where they're first written", async () => {
    const post = { data: { children: [{ data: { title: 'A gull', url_overridden_by_dest: 'https://i.redd.it/gull.png' } }] } }
    const fetch: Deps['fetch'] = async (url) => (url.includes('i.redd.it') ? new Response('png', { headers: { 'content-type': 'image/png' } }) : Response.json([post]))
    const read = await readLink('https://www.reddit.com/r/birds/comments/1abc/gull/', ALL, deps(fetch))
    expect(read.pictures).toEqual([join(dir, 'reddit-1abc', 'picture-1.png')])
    expect(existsSync(read.pictures[0]!)).toBe(true)
    expect(readFileSync(join(dir, 'reddit-1abc', 'read.json'), 'utf8')).not.toContain('.new-')
  })
})

describe('after a crash part way', () => {
  it('the copy being replaced comes back, and half-written reads are cleared', async () => {
    const { id } = await readLink(LINK, ALL, deps(async () => page('First')))
    // Between the two renames: the old copy moved aside, the new one not in place yet.
    renameSync(join(dir, id), join(dir, `.old-${id}~aB3dE6`))
    mkdirSync(join(dir, '.new-aB3dE6'))
    writeFileSync(join(dir, '.new-aB3dE6', 'picture-1.jpg'), 'half')
    const error = await failure(readLink(LINK, ALL, deps(offline)))
    expect(error.saved?.file).toBe(join(dir, id, 'read.md'))
    expect(folders()).toEqual([id])
    expect(saved()).toMatch(/First/)
  })

  it('a copy already replaced is cleared', async () => {
    const { id } = await readLink(LINK, ALL, deps(async () => page('Second')))
    mkdirSync(join(dir, `.old-${id}~aB3dE6`))
    await readLink('https://news.example.com/other', ALL, deps(async () => page('Other')))
    expect(folders().filter((name) => name.startsWith('.'))).toEqual([])
    expect(readFileSync(join(dir, id, 'read.md'), 'utf8')).toMatch(/Second/)
  })
})

describe('two reads at once', () => {
  // A site that answers only when told to.
  function slowSite() {
    const waiting: (() => void)[] = []
    const asked: string[] = []
    const fetch: Deps['fetch'] = (url) => {
      asked.push(url)
      return new Promise((resolve) => waiting.push(() => resolve(page(`Answer ${asked.length}`))))
    }
    return { fetch, asked, answer: () => waiting.splice(0).forEach((go) => go()) }
  }

  it('of the same link share one read, and both succeed', async () => {
    const site = slowSite()
    const host = { storage: { dir: join(root, 'ext') }, space: () => ({ id: 's' }), chatStorage: () => ({ dir: join(root, 'space') }), run: nothingRuns, extensionEnabled: () => false }
    const tool = createLinkReader({ fetch: site.fetch }).tools![0]!
    const read = () => tool.run({ url: LINK }, { caller: { id: 's', name: 's', engine: 'fake' }, values: {}, host: host as never }) as Promise<{ isError?: boolean; content: { text: string }[] }>
    const both = Promise.all([read(), read()])
    await expect.poll(() => site.asked.length).toBeGreaterThan(0)
    site.answer()
    const [one, two] = await both
    expect(one.isError).toBeUndefined()
    expect(two).toEqual(one)
    expect(site.asked).toEqual([LINK])
    expect(folders()).toHaveLength(1)
  })

  it('of the same link with other options go one after the other', async () => {
    const site = slowSite()
    const first = readLink(LINK, ALL, deps(site.fetch))
    const second = readLink(LINK, { ...ALL, pictures: false }, deps(site.fetch))
    await expect.poll(() => site.asked.length).toBe(1)
    site.answer()
    expect((await first).text).toMatch(/Answer 1/)
    await expect.poll(() => site.asked.length).toBe(2)
    site.answer()
    expect((await second).text).toMatch(/Answer 2/)
    expect(folders()).toHaveLength(1)
  })

  it("of different links leave each other's half-written folders alone", async () => {
    const slow = slowSite()
    const first = readLink(LINK, ALL, deps(slow.fetch))
    await expect.poll(() => slow.asked.length).toBe(1)
    await readLink('https://news.example.com/other', ALL, deps(async () => page('Other')))
    slow.answer()
    await first
    expect(folders()).toHaveLength(2)
  })

  it('a read that failed is not shared with the next one', async () => {
    await failure(readLink(LINK, ALL, deps(offline)))
    expect((await readLink(LINK, ALL, deps(async () => page('Back')))).text).toMatch(/Back/)
  })
})
