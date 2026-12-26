import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseHTML } from 'linkedom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExtensionRun } from '@kothar/extension-api'
import { extractorFor, firstScript, SETTLE_TRIES, tabsOf, WAIT_SCRIPT, type BrowserRoute } from './browser.ts'
import { extractPage, type ExtractOptions } from './extract.ts'
import { formatPost } from './format.ts'
import { failureText, ReadError } from './honest.ts'
import { createLinkReader, TOOL } from './index.ts'
import { readLink, type Deps } from './reader.ts'
import { listingIdOf, parseLink, readIdOf, siteOf, type MarketSite } from './sites.ts'
import { pathsOf } from './tools.ts'

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
const extract = (name: string, href: string, options: Partial<ExtractOptions> & { site: string }) =>
  extractPage(parseHTML(fixture(name)).document as unknown as Document, href, { listing: false, textMax: 2000, maxListings: 50, ...options })

const AsyncFunction = (async () => {}).constructor as new (body: string) => unknown
const isExpression = (script: string) => {
  try {
    new AsyncFunction(`return (${script}\n)`)
    return true
  } catch {
    return false
  }
}

const cleanups: string[] = []
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Route = { status?: number; body: string; url?: string }
function fakeFetch(routes: Record<string, Route>, seen: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input)
    seen.push(url)
    const key = Object.keys(routes).find((prefix) => url.startsWith(prefix))
    if (!key) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    const route = routes[key]!
    const response = new Response(route.body, { status: route.status ?? 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
    Object.defineProperty(response, 'url', { value: route.url ?? url })
    return response
  }) as typeof fetch
}

// The user's Chrome as Browser's tools show it to one chat: tabs with short ids, the chat's own tab ("yours"), pages
// from fixtures, and browser_eval running its script in the page, its result cut at 8,000 characters as Browser cuts it.
type Tab = { id: string; url: string; doc?: Document; kept: Record<string, unknown>; finish?: () => void }
// later: a page that a bot check reloads into the given page during the first wait after it opened (Chrome passing the
// check by itself). loading: a page Browser hands back still streaming in, parsed only once a script runs in it.
function fakeChrome(pages: Record<string, string>, options: { tabs?: { url: string; yours?: boolean }[]; failOpen?: string; later?: Record<string, string>; loading?: Record<string, string> } = {}) {
  const tabs: Tab[] = []
  let next = 1
  let yours: string | undefined
  const calls: { name: string; input: Record<string, unknown> }[] = []
  const results: string[] = []
  const add = (url: string) => {
    const tab: Tab = { id: `t${next++}`, url, kept: {}, ...(pages[url] !== undefined && { doc: parseHTML(pages[url]!).document as unknown as Document }) }
    tabs.push(tab)
    return tab
  }
  for (const tab of options.tabs ?? []) {
    const added = add(tab.url)
    if (tab.yours) yours = added.id
  }
  const mine = () => tabs.find((t) => t.id === yours)
  const go = (tab: Tab, url: string) => {
    if (options.failOpen) throw new Error(options.failOpen)
    tab.url = url
    tab.doc = pages[url] !== undefined ? (parseHTML(pages[url]!).document as unknown as Document) : undefined
    tab.kept = {}
    tab.finish = undefined
    const full = options.loading?.[url]
    if (full !== undefined) {
      const doc = parseHTML('<!doctype html><html><head></head><body></body></html>').document
      Object.defineProperty(doc, 'readyState', { value: 'loading', configurable: true })
      tab.doc = doc as unknown as Document
      tab.finish = () => {
        doc.documentElement.innerHTML = parseHTML(full).document.documentElement.innerHTML
        Object.defineProperty(doc, 'readyState', { value: 'interactive', configurable: true })
        doc.dispatchEvent(new (parseHTML('').Event)('DOMContentLoaded'))
      }
    }
  }
  const call = async (name: string, input: Record<string, unknown>): Promise<unknown> => {
    calls.push({ name, input })
    if (name === 'browser_tabs') {
      if (input.action === 'close') {
        const at = tabs.findIndex((t) => t.id === input.tab)
        if (at < 0) throw new Error(`No tab ${input.tab}`)
        tabs.splice(at, 1)
        if (yours === input.tab) yours = undefined
      }
      if (input.action === 'switch') {
        yours = String(input.tab)
        return 'snapshot'
      }
      return tabs.map((t) => `${t.id}: ${t.id === yours ? '(yours) ' : ''}${t.url}`).join('\n') || '(no tabs)'
    }
    if (name === 'browser_open') {
      // As Browser does: the chat's tab first (a free blank one, or a new one), then a new tab when asked.
      if (!mine()) yours = (tabs.find((t) => t.url === 'about:blank') ?? add('about:blank')).id
      if (input.newTab) yours = add('about:blank').id
      go(mine()!, String(input.url))
      return `snapshot of ${input.url}`
    }
    if (name === 'browser_eval') {
      const tab = mine()!
      if (!tab.doc) throw new Error('Runtime.evaluate: no page')
      const script = String(input.script)
      if (script === WAIT_SCRIPT) {
        const reloaded = options.later?.[tab.url]
        if (reloaded === undefined) return 'null'
        delete options.later![tab.url]
        tab.doc = parseHTML(reloaded).document as unknown as Document
        tab.kept = {}
        throw new Error('Runtime.evaluate: Inspected target navigated or closed')
      }
      const finish = tab.finish
      tab.finish = undefined
      if (finish) setImmediate(finish)
      // As Browser does: a script that parses as one expression is returned, else it's a function body.
      const body = isExpression(script) ? `return (${script}\n)` : script
      const page = { document: tab.doc, location: { href: tab.url }, globalThis: Object.assign(tab.kept, { document: tab.doc }) }
      const value = await new Function('document', 'location', 'globalThis', `return (async function () { ${body}\n })()`)(page.document, page.location, page.globalThis)
      const text = JSON.stringify(value)
      results.push(text)
      return text.length > 8000 ? `${text.slice(0, 8000)}… (${text.length - 8000} more characters cut)` : text
    }
    throw new Error(`No tool "${name}" is on for chat`)
  }
  return { call, calls, tabs, results, yours: () => yours }
}

function deps(fetchImpl: typeof fetch, browser?: BrowserRoute): Deps {
  const root = mkdtempSync(join(tmpdir(), 'link-reader-market-'))
  cleanups.push(root)
  const run: ExtensionRun = async () => ({ code: 1, stdout: '', stderr: '' })
  return { run, fetch: fetchImpl, paths: pathsOf(join(root, 'ext')), dir: join(root, 'space'), transcribeOn: true, ...(browser && { browser }) }
}
const ON = { transcribe: true, pictures: true }
const route = (chrome: ReturnType<typeof fakeChrome>, on = true, connected = true): BrowserRoute => ({ on, connected: () => connected, call: chrome.call })

describe('marketplace links', () => {
  it.each([
    ['https://www.facebook.com/marketplace/item/880000000000001/?ref=search', 'facebook', '880000000000001'],
    ['https://www.facebook.com/marketplace/toronto/search/?query=bike', 'facebook', undefined],
    ['https://www.ebay.com/itm/226000000001', 'ebay', '226000000001'],
    ['https://www.ebay.co.uk/itm/trek-bike/226000000001?hash=1', 'ebay', '226000000001'],
    ['https://www.ebay.ca/sch/i.html?_nkw=bike', 'ebay', undefined],
    ['https://www.kijiji.ca/v-road-bike/hamilton/road-bike/1736635443', 'kijiji', '1736635443'],
    ['https://www.kijiji.ca/b-canada/road-bike/k0l0', 'kijiji', undefined],
    ['https://www.karrotmarket.com/ca/buy-sell/5cdwsufbib28/', 'karrot', '5cdwsufbib28'],
    ['https://www.karrotmarket.com/ca/buy-sell/all/?search=bike', 'karrot', undefined],
    ['https://www.daangn.com/kr/buy-sell/%EC%9E%90%EC%A0%84%EA%B1%B0-ab1cd2ef3/', 'karrot', 'ab1cd2ef3'],
    ['https://www.daangn.com/articles/123456789', 'karrot', '123456789'],
  ])('%s', (link, site, id) => {
    const url = parseLink(link)
    expect(siteOf(url)).toBe(site)
    expect(listingIdOf(url, site as MarketSite)).toBe(id)
    expect(readIdOf(url, siteOf(url))).toMatch(id ? new RegExp(`^${site}-${id}$`) : new RegExp(`^${site}-`))
  })

  it("Facebook outside Marketplace, and look-alike hosts, aren't marketplaces", () => {
    expect(siteOf(parseLink('https://www.facebook.com/somepage'))).toBe('web')
    expect(siteOf(parseLink('https://notebay.com/itm/1'))).toBe('web')
  })
})

describe('reading a listing or a search page', () => {
  it('Kijiji: a listing from its structured data and its own, seller included', () => {
    const got = extract('kijiji-listing.html', 'https://www.kijiji.ca/v-road-bike/hamilton/steel-road-bike/1700000001', { site: 'kijiji', listing: true })
    expect(got.listing).toMatchObject({
      title: 'Steel road bike',
      price: 'CA$325',
      location: 'Dunnville, ON N1A 0A0, Hamilton',
      seller: 'Sam',
      condition: 'Used - Good',
      description: 'Steel frame, 12 speeds, new tires. Pick up only.',
      posted: '2026-12-01',
      id: '1700000001',
    })
    // The same photo at another size counts once; the site's share picture isn't the listing's.
    expect(got.listing!.photos).toEqual(['https://media.kijiji.ca/api/v1/ads/images/aa/1?rule=kijijica-640-webp', 'https://media.kijiji.ca/api/v1/ads/images/aa/2?rule=kijijica-640-webp'])
    expect(got.listings).toEqual([])
  })

  it('Kijiji: a search page lists each listing, a price to ask for included', () => {
    const got = extract('kijiji-search.html', 'https://www.kijiji.ca/b-canada/road-bike/k0l0', { site: 'kijiji' })
    expect(got.listings).toHaveLength(2)
    expect(got.listings[0]).toMatchObject({ title: 'Steel road bike', price: 'CA$325', location: 'Dunnville, ON N1A 0A0', seller: 'Sam', condition: 'Used, good', posted: '2026-12-01T18:56:03.000Z', url: 'https://www.kijiji.ca/v-road-bike/hamilton/steel-road-bike/1700000001' })
    expect(got.listings[1]).toMatchObject({ title: 'Tandem bike', price: 'Contact for price', condition: 'Used, like new' })
  })

  it("Karrot: a listing, not the other listings its page recommends", () => {
    const got = extract('karrot-listing.html', 'https://www.karrotmarket.com/ca/buy-sell/gh78ij90kl12/', { site: 'karrot', listing: true })
    expect(got.listing).toMatchObject({ title: 'Pink mountain bike', price: 'CA$39', location: 'Agincourt', seller: 'kai', condition: 'Used', posted: '2026-12-14T15:13:14Z', description: 'Hand brakes and twist shifters. 24 inch wheels.' })
    expect(got.listing!.photos).toEqual(['https://img.example-karrot.net/b/1.webp?s=1440x1440', 'https://img.example-karrot.net/b/2.webp?s=1440x1440'])
  })

  it('Karrot: a search page joins its structured data with where each listing is, and skips wanted ads', () => {
    const got = extract('karrot-search.html', 'https://www.karrotmarket.com/ca/buy-sell/all/?search=bike', { site: 'karrot' })
    expect(got.listings.map((l) => [l.title, l.price, l.location, l.condition])).toEqual([
      ['Kids bicycle', 'CA$20', 'Buttonville', 'Used'],
      ['Pink mountain bike', 'CA$39', 'Agincourt', 'New'],
    ])
  })

  it('Karrot in Korea (daangn.com): Korean text and won', () => {
    const got = extract('daangn-listing.html', 'https://www.daangn.com/kr/buy-sell/%EC%A0%91%EC%9D%B4%EC%8B%9D-%EC%9E%90%EC%A0%84%EA%B1%B0-ab1cd2ef3/', { site: 'karrot', listing: true })
    expect(got.listing).toMatchObject({ title: '접이식 자전거', price: '₩150,000', location: '역삼동', seller: '당근이', condition: 'Used' })
  })

  it("Karrot in Korea (daangn.com): a search page's data gives every listing its place and date, not only the cards on show", () => {
    const got = extract('daangn-search-remix.html', 'https://www.daangn.com/kr/search/buy-sell/?q=%EC%9E%90%EC%A0%84%EA%B1%B0', { site: 'karrot' })
    expect(got.listings.map((l) => [l.id, l.price, l.location, l.posted])).toEqual([
      ['aa11bb22cc33', '₩150,000', '역삼동', '2026-12-20T10:00:00.000+09:00'],
      ['dd44ee55ff66', '₩300,000', '서초동', '2026-12-19T09:30:00.000+09:00'],
      ['gg77hh88ii99', '₩50,000', '반포동', '2026-12-18T08:00:00.000+09:00'],
    ])
  })

  it("Karrot in Korea (daangn.com): a listing as its page keeps it, with its place, date, seller and every photo", () => {
    const got = extract('daangn-listing-remix.html', 'https://www.daangn.com/kr/buy-sell/%EB%AF%B8%EB%8B%88%EB%B2%A8%EB%A1%9C-%ED%99%94%EC%9D%B4%ED%8A%B8-zz11yy22xx33/', { site: 'karrot', listing: true })
    expect(got.listing).toMatchObject({ title: '미니벨로 화이트', price: '₩90,000', location: '역삼2동', seller: '자전거왕', condition: 'Used', posted: '2026-12-21T16:47:09.976+09:00', id: 'zz11yy22xx33' })
    expect(got.listing!.photos).toEqual(['https://img.example-karrot.net/kr/m1.webp', 'https://img.example-karrot.net/kr/m2.webp'])
  })

  it("eBay: a search page's cards as eBay draws them since late 2026 (su-item-card)", () => {
    const got = extract('ebay-search-cards.html', 'https://www.ebay.com/sch/i.html?_nkw=road+bike', { site: 'ebay' })
    expect(got.listings).toEqual([
      expect.objectContaining({ title: 'Steel touring bike 58cm', price: '$420.00', condition: 'Pre-Owned', location: 'Canada', seller: 'pedalpusher 99.1% positive (512)', photos: ['https://i.ebayimg.com/images/g/aa1/s-l500.webp'], id: '226000000101' }),
      expect.objectContaining({ title: 'Aluminium gravel bike', price: '$1,099.99', condition: 'Brand New', location: 'United States', seller: 'gravelgoods 100% positive (88)', photos: ['https://i.ebayimg.com/images/g/bb2/s-l500.webp'], id: '226000000102' }),
    ])
  })

  it("eBay: a listing from its page, and where its description is", () => {
    const got = extract('ebay-listing.html', 'https://www.ebay.com/itm/226000000001', { site: 'ebay', listing: true })
    expect(got.listing).toMatchObject({ title: 'Trek Domane road bike 56cm', price: '$650', condition: 'Used', seller: 'bikeshop', location: 'Toronto, Ontario, Canada' })
    expect(got.listing!.photos).toEqual(['https://i.ebayimg.com/images/g/aaa/s-l1600.jpg', 'https://i.ebayimg.com/images/g/ccc/s-l1600.jpg'])
    expect(got.descriptionFrame).toBe('https://itm.ebaydesc.com/itmdesc/226000000001?t=0')
  })

  it("eBay: a search page's cards, old and new, without its \"Shop on eBay\" placeholder", () => {
    const got = extract('ebay-search.html', 'https://www.ebay.com/sch/i.html?_nkw=road+bike', { site: 'ebay' })
    expect(got.listings.map((l) => [l.title, l.price, l.condition, l.location])).toEqual([
      ['Trek Domane road bike 56cm', '$650.00', 'Pre-Owned', 'Canada'],
      ['Giant Contend road bike', 'C $899.99', 'Brand New', 'United States'],
    ])
    expect(got.listings[0]).toMatchObject({ seller: 'bikeshop (1,234) 99.8%', photos: ['https://i.ebayimg.com/images/g/aaa/s-l500.jpg'], id: '226000000001' })
  })

  it("Facebook: a listing from the page's data, not the related ones beside it", () => {
    const got = extract('facebook-listing.html', 'https://www.facebook.com/marketplace/item/880000000000001/', { site: 'facebook', listing: true })
    expect(got.listing).toMatchObject({
      title: 'Specialized Allez road bike',
      price: 'CA$450',
      location: 'Toronto, ON',
      seller: 'Alex Example',
      condition: 'Used – good',
      description: '54cm frame. Tune-up last spring. No trades.',
      posted: new Date(1797000000 * 1000).toISOString(),
      photos: ['https://scontent.example-fb.net/v/1.jpg?oh=1', 'https://scontent.example-fb.net/v/1b.jpg?oh=3'],
    })
    expect(got.login).toBe(false)
  })

  it("Facebook: a listing whose page keeps its photos apart from its title gets them all, in the page's order", () => {
    const got = extract('facebook-listing-split.html', 'https://www.facebook.com/marketplace/item/880000000000003/', { site: 'facebook', listing: true })
    expect(got.listing).toMatchObject({
      title: 'Specialized Hard Rock Bike',
      price: 'CA$150',
      location: 'Toronto, ON',
      seller: 'Sam Example',
      condition: 'Used - Good',
      photos: ['https://scontent.example-fb.net/v/t39/1.jpg?stp=p720', 'https://scontent.example-fb.net/v/t45/2.jpg?stp=p720', 'https://scontent.example-fb.net/v/t45/3.jpg?stp=p720'],
    })
    // Built for Facebook alone, as Browser sends it, the script finds them too.
    const page = parseHTML(fixture('facebook-listing-split.html')).document
    const built = new Function('document', 'href', 'opts', `return (${extractorFor('facebook')})(document, href, opts)`)
    expect(built(page, 'https://www.facebook.com/marketplace/item/880000000000003/', { site: 'facebook', listing: true, textMax: 2000, maxListings: 50 }).listing.photos).toHaveLength(3)
  })

  it("Facebook: a search page from its data, or from its links when the data's gone", () => {
    const data = extract('facebook-search.html', 'https://www.facebook.com/marketplace/toronto/search/?query=road%20bike', { site: 'facebook' })
    expect(data.listings.map((l) => [l.title, l.price, l.location, l.url])).toEqual([
      ['Specialized Allez road bike', 'CA$450', 'Toronto, ON', 'https://www.facebook.com/marketplace/item/880000000000001/'],
      ['Fixie, needs work', 'Free', 'Mississauga, ON', 'https://www.facebook.com/marketplace/item/880000000000002/'],
    ])
    const links = extract('facebook-search-dom.html', 'https://www.facebook.com/marketplace/toronto/search/?query=road%20bike', { site: 'facebook' })
    expect(links.listings.map((l) => [l.title, l.price, l.location])).toEqual([
      ['Specialized Allez road bike', 'CA$450', 'Toronto, ON'],
      ['Cervelo R3', 'CA$1,200', 'Oakville, ON'],
    ])
  })

  it("Facebook's sign-in wall is a sign-in wall", () => {
    expect(extract('facebook-login.html', 'https://www.facebook.com/marketplace/item/1/', { site: 'facebook', listing: true }).login).toBe(true)
  })
})

describe('the plain route', () => {
  it('reads a Kijiji search with one fetch, and the agent gets every listing', async () => {
    const seen: string[] = []
    const post = await readLink('https://www.kijiji.ca/b-canada/road-bike/k0l0', ON, deps(fakeFetch({ 'https://www.kijiji.ca/': { body: fixture('kijiji-search.html') } }, seen)))
    expect(seen).toHaveLength(1)
    expect(post).toMatchObject({ site: 'kijiji', kind: 'listings' })
    const { reply } = formatPost(post, '/tmp/x')
    expect(reply).toContain('Read https://www.kijiji.ca/b-canada/road-bike/k0l0 (Kijiji search: 2 listings)')
    expect(reply).toContain('1. Steel road bike — CA$325 · Used, good · Dunnville, ON N1A 0A0 · seller Sam · posted 2026-12-01T18:56:03Z')
  })

  it("reads a Facebook Marketplace listing with one plain fetch, sent the way a browser sends a pasted link (it answers 400 otherwise)", async () => {
    const seen: string[] = []
    const page = fakeFetch({ 'https://www.facebook.com/': { body: fixture('facebook-listing-split.html') } }, seen)
    const facebook = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      if (headers.get('sec-fetch-site') !== 'none') return new Response('<html><title>Error</title></html>', { status: 400 })
      return page(input, init)
    }) as typeof fetch
    const post = await readLink('https://www.facebook.com/marketplace/item/880000000000003/', ON, deps(facebook))
    expect(seen).toHaveLength(1)
    expect(post).toMatchObject({ site: 'facebook', kind: 'listing', listing: { title: 'Specialized Hard Rock Bike', price: 'CA$150' } })
    expect(post.listing?.photos).toHaveLength(3)
  })

  it("reads an eBay listing's description from its own page", async () => {
    const fetchImpl = fakeFetch({ 'https://www.ebay.com/itm/': { body: fixture('ebay-listing.html') }, 'https://itm.ebaydesc.com/': { body: fixture('ebay-description.html') } })
    const post = await readLink('https://www.ebay.com/itm/226000000001', ON, deps(fetchImpl))
    expect(post.listing?.description).toBe('Ridden two seasons.\n\nShimano 105, carbon fork.')
    const { reply } = formatPost(post, '/tmp/x')
    expect(reply).toMatch(/Title: Trek Domane road bike 56cm\n[\s\S]*Price: \$650\nCondition: Used\nLocation: Toronto, Ontario, Canada\nSeller: bikeshop\nDescription:\nRidden two seasons\./)
    expect(reply).toContain('Photos (2, not downloaded):\n- https://i.ebayimg.com/images/g/aaa/s-l1600.jpg')
  })

  it('a bot check (daangn answered with AWS WAF) is a block, not a page', async () => {
    const fetchImpl = fakeFetch({ 'https://www.daangn.com/': { status: 202, body: fixture('daangn-waf.html') } })
    await expect(readLink('https://www.daangn.com/kr/buy-sell/?search=bike', ON, deps(fetchImpl))).rejects.toMatchObject({ kind: 'blocked', message: expect.stringMatching(/AWS bot check/) })
  })
})

describe('reading in your Chrome through Browser', () => {
  const blocked = () => fakeFetch({ 'https://www.ebay.com/': { status: 403, body: fixture('ebay-blocked.html') } })

  it("a page Browser hands back still streaming in (a big eBay search) is read once it's parsed, not as a blank page", async () => {
    const url = 'https://www.ebay.com/sch/i.html?_nkw=road+bike'
    const chrome = fakeChrome({}, { loading: { [url]: fixture('ebay-search-cards.html') } })
    const post = await readLink(url, ON, deps(blocked(), route(chrome)))
    expect(post.listings!.map((l) => l.title)).toEqual(['Steel touring bike 58cm', 'Aluminium gravel bike'])
    expect(chrome.tabs).toEqual([])
  })

  it('a page that led Chrome to a private address is refused, and nothing of it comes back', async () => {
    const url = 'https://www.ebay.com/sch/i.html?_nkw=road+bike'
    const chrome = fakeChrome({ [url]: fixture('ebay-search-cards.html') })
    const asked: string[] = []
    const isPublic = async (at: URL) => (asked.push(at.href), false)
    const error = await readLink(url, ON, deps(blocked(), { ...route(chrome), isPublic })).then(() => undefined, (e: unknown) => e as ReadError)
    expect(error).toMatchObject({ kind: 'unsupported', message: expect.stringMatching(/led your Chrome to www\.ebay\.com, which isn't a public address/) })
    expect(asked).toEqual([url])
    expect(chrome.tabs).toEqual([])
  })

  it("a bot check Chrome passes by itself (daangn's AWS WAF) reloads into the page: read again once it has", async () => {
    const url = 'https://www.daangn.com/kr/buy-sell/?search=%EC%9E%90%EC%A0%84%EA%B1%B0'
    const chrome = fakeChrome({ [url]: fixture('daangn-waf.html') }, { later: { [url]: fixture('daangn-search-remix.html') } })
    const fetchImpl = fakeFetch({ 'https://www.daangn.com/': { status: 202, body: fixture('daangn-waf.html') } })
    const post = await readLink(url, ON, deps(fetchImpl, route(chrome)))
    expect(post.listings!.map((l) => [l.title, l.location])).toEqual([
      ['접이식 자전거', '역삼동'],
      ['로드 자전거', '서초동'],
      ['아동용 자전거', '반포동'],
    ])
    expect(chrome.tabs).toEqual([])
  })

  it(`a page that stays blank in Chrome is read ${SETTLE_TRIES} times, then says it's empty`, async () => {
    const url = 'https://www.ebay.com/sch/i.html?_nkw=road+bike'
    const chrome = fakeChrome({ [url]: '<!doctype html><html><head><title></title></head><body></body></html>' })
    await expect(readLink(url, ON, deps(blocked(), route(chrome)))).rejects.toMatchObject({ kind: 'empty' })
    const scripts = chrome.calls.filter((c) => c.name === 'browser_eval').map((c) => c.input.script)
    expect(scripts.filter((script) => script !== WAIT_SCRIPT)).toHaveLength(SETTLE_TRIES)
    expect(scripts.filter((script) => script === WAIT_SCRIPT)).toHaveLength(SETTLE_TRIES - 1)
    expect(chrome.tabs).toEqual([])
  })

  it("eBay's 403: the search is read in a background tab, which is closed after, and the chat gets its own tab back", async () => {
    const url = 'https://www.ebay.com/sch/i.html?_nkw=road+bike'
    const chrome = fakeChrome({ [url]: fixture('ebay-search.html') }, { tabs: [{ url: 'https://example.com/', yours: true }, { url: 'https://other.example/' }] })
    const post = await readLink(url, ON, deps(blocked(), route(chrome)))
    expect(post).toMatchObject({ site: 'ebay', kind: 'listings' })
    expect(post.listings!.map((l) => l.title)).toEqual(['Trek Domane road bike 56cm', 'Giant Contend road bike'])
    expect(post.notes[0]).toBe("Read in your own Chrome through Kothar's Browser, because a plain read failed: eBay answered 403 to a reader that isn't signed in.")
    // Only the tab it opened went; the others stayed, and the chat's tab is its own again.
    expect(chrome.tabs.map((t) => t.url)).toEqual(['https://example.com/', 'https://other.example/'])
    expect(chrome.yours()).toBe('t1')
    expect(chrome.calls.map((c) => `${c.name} ${c.input.action ?? ''}`.trim())).toEqual(['browser_tabs list', 'browser_open', 'browser_eval', 'browser_tabs list', 'browser_tabs close', 'browser_tabs switch'])
    expect(chrome.calls[1]!.input).toEqual({ url, newTab: true })
  })

  it("Facebook Marketplace signed in: a listing, with a chat that had no tab left with none", async () => {
    const url = 'https://www.facebook.com/marketplace/item/880000000000001/'
    const chrome = fakeChrome({ [url]: fixture('facebook-listing.html') })
    const fetchImpl = fakeFetch({ 'https://www.facebook.com/': { status: 400, body: '<html><head><title>Error</title></head><body><h1>Sorry, something went wrong.</h1></body></html>' } })
    const post = await readLink(url, ON, deps(fetchImpl, route(chrome)))
    expect(post).toMatchObject({ site: 'facebook', kind: 'listing', title: 'Specialized Allez road bike', listing: { price: 'CA$450', seller: 'Alex Example' } })
    expect(chrome.tabs).toEqual([])
    expect(chrome.yours()).toBeUndefined()
  })

  it('a big search comes back gzipped, in one part under the 8,000 characters Browser hands back', async () => {
    const url = 'https://www.karrotmarket.com/ca/buy-sell/all/?search=bike'
    const items = Array.from({ length: 50 }, (_, i) => ({
      '@type': 'ListItem',
      item: { '@type': 'Product', name: `자전거 ${i} "quoted" \\ ${'긴 설명 '.repeat(20)}`, image: `https://img.example-karrot.net/${i}.webp`, url: `https://www.karrotmarket.com/ca/buy-sell/item${i}abcdef/`, offers: { price: String(10 + i), priceCurrency: 'CAD' } },
    }))
    const page = `<html><head><title>bike</title><script type="application/ld+json">${JSON.stringify({ '@type': 'ItemList', itemListElement: items })}</script></head><body><main>bike</main></body></html>`
    const chrome = fakeChrome({ [url]: page })
    const fetchImpl = fakeFetch({ 'https://www.karrotmarket.com/': { status: 202, body: fixture('daangn-waf.html') } })
    const post = await readLink(url, ON, deps(fetchImpl, route(chrome)))
    expect(post.listings).toHaveLength(50)
    expect(post.listings![49]).toMatchObject({ title: expect.stringMatching(/^자전거 49 "quoted" \\ 긴 설명/), price: 'CA$59' })
    expect(chrome.results).toHaveLength(1)
    expect(JSON.parse(chrome.results[0]!)).toMatchObject({ gzip: true })
    for (const result of chrome.results) expect(result.length).toBeLessThanOrEqual(8000)
    expect(chrome.tabs).toEqual([])
  })

  it("any site: a page behind a bot check is read as text in your Chrome", async () => {
    const url = 'https://news.example.com/story'
    const chrome = fakeChrome({ [url]: fixture('article.html') })
    const fetchImpl = fakeFetch({ 'https://news.example.com/': { status: 403, body: fixture('cloudflare.html') } })
    const post = await readLink(url, ON, deps(fetchImpl, route(chrome)))
    expect(post).toMatchObject({ site: 'web', kind: 'page' })
    expect(post.text).toContain("The harbour town's new tide gauge went live on Monday")
    expect(post.notes[0]).toMatch(/^Read in your own Chrome through Kothar's Browser, because a plain read failed: Cloudflare/)
  })

  it("Chrome not signed in either: says to sign in there, and still closes its tab", async () => {
    const url = 'https://www.facebook.com/marketplace/item/880000000000001/'
    const chrome = fakeChrome({ [url]: fixture('facebook-login.html') })
    const fetchImpl = fakeFetch({ 'https://www.facebook.com/': { status: 400, body: '<html><body>Error</body></html>' } })
    const error = await readLink(url, ON, deps(fetchImpl, route(chrome))).then(() => { throw new Error('read') }, (e: unknown) => e as ReadError)
    expect(error).toMatchObject({ kind: 'login', message: 'facebook.com showed its sign-in page in your Chrome too: sign in to facebook.com in Chrome, then read the link again' })
    expect(chrome.tabs).toEqual([])
  })

  it("Browser not connected: says so and how, and touches nothing", async () => {
    const chrome = fakeChrome({})
    const error = await readLink('https://www.ebay.com/itm/226000000001', ON, deps(blocked(), route(chrome, true, false))).then(() => { throw new Error('read') }, (e: unknown) => e as ReadError)
    expect(error.kind).toBe('needs-browser')
    expect(error.message).toBe(
      "eBay answered 403 to a reader that isn't signed in. Link Reader can read pages like this in your own Chrome, where you're signed in, but Kothar's Browser isn't connected: connect it in Settings → Browser",
    )
    expect(failureText('https://www.ebay.com/itm/226000000001', error)).toMatch(/^Couldn't read .*\nNeeds Browser: eBay answered 403/)
    expect(chrome.calls).toEqual([])
  })

  it("Browser on but its tools aren't (never connected): the same answer", async () => {
    const call = async () => {
      throw new Error('No tool "browser_tabs" is on for Space')
    }
    const error = await readLink('https://www.ebay.com/itm/226000000001', ON, deps(blocked(), { on: true, connected: () => true, call })).then(() => { throw new Error('read') }, (e: unknown) => e as ReadError)
    expect(error).toMatchObject({ kind: 'needs-browser', message: expect.stringMatching(/connect it in Settings → Browser$/) })
  })

  it('the setting off: the plain failure, with the setting named, and Browser left alone', async () => {
    const chrome = fakeChrome({})
    const error = await readLink('https://www.ebay.com/itm/226000000001', ON, deps(blocked(), route(chrome, false))).then(() => { throw new Error('read') }, (e: unknown) => e as ReadError)
    expect(error).toMatchObject({ kind: 'blocked', message: expect.stringMatching(/off in Link Reader's settings \(Use Browser for pages that need sign-in\)$/) })
    expect(chrome.calls).toEqual([])
  })

  it("a page that won't open: the reason, and no tab left behind", async () => {
    const chrome = fakeChrome({}, { failOpen: 'net::ERR_NAME_NOT_RESOLVED', tabs: [{ url: 'https://example.com/', yours: true }] })
    const error = await readLink('https://www.ebay.com/itm/226000000001', ON, deps(blocked(), route(chrome))).then(() => { throw new Error('read') }, (e: unknown) => e as ReadError)
    expect(error.message).toMatch(/reading it in your Chrome failed too: Kothar's Browser couldn't read it: net::ERR_NAME_NOT_RESOLVED$/)
    expect(chrome.tabs.map((t) => t.url)).toEqual(['https://example.com/'])
    expect(chrome.yours()).toBe('t1')
  })

  it("a failure Browser can't help with (a missing page) doesn't open Chrome", async () => {
    const chrome = fakeChrome({})
    const fetchImpl = fakeFetch({ 'https://www.kijiji.ca/': { status: 404, body: '<html><body>Not found</body></html>' } })
    await expect(readLink('https://www.kijiji.ca/v-bike/x/y/1700000001', ON, deps(fetchImpl, route(chrome)))).rejects.toMatchObject({ kind: 'not-found' })
    expect(chrome.calls).toEqual([])
  })

  it("the script Browser runs carries only its own site's parser, minified", () => {
    const script = (site: string) => firstScript({ site, listing: false, textMax: 10, maxListings: 5 })
    // Each site's own marks: eBay's result cards, Kijiji's Apollo listings, Karrot's articles.
    const marks = { ebay: 's-item__title', kijiji: 'posterInfo', karrot: 'priceDescription' }
    for (const site of ['facebook', 'karrot', 'kijiji', 'ebay', 'web']) {
      for (const [owner, mark] of Object.entries(marks)) expect(script(site).includes(mark), `${site} script has ${owner}'s ${mark}`).toBe(owner === site)
      // About 19,700 characters when it carried the whole extractor, comments and all.
      expect(script(site).length).toBeLessThan(11_000)
    }
  })

  it("reads Browser's tab list", () => {
    expect(tabsOf("t1: (yours) A — https://a\nt2: (another chat's) B — https://b\nt3: https://c")).toEqual([
      { id: 't1', whose: 'yours' },
      { id: 't2', whose: 'other' },
      { id: 't3', whose: 'free' },
    ])
  })
})

// Fewer Browser steps per read: each browser_eval is a step in the chat's Activity, and a round trip to Chrome.
describe('Browser steps per read', () => {
  // Words that don't repeat the way a test page's usually do, so gzip does about as well as on a real page.
  let seed = 7
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  const vocabulary = Array.from({ length: 3000 }, (_, i) => Array.from({ length: 3 + (i % 7) }, () => 'abcdefghijklmnopqrstuvwxyz'[Math.floor(random() * 26)]).join(''))
  const words = (n: number) => Array.from({ length: n }, () => vocabulary[Math.floor(random() * vocabulary.length)]).join(' ')
  const longText = (paragraphs: number) => Array.from({ length: paragraphs }, (_, i) => `<p>${i}: ${words(14)} "quoted" \\ ${i % 9 ? '' : '긴 설명'}</p>`).join('')
  const blocked = (origin: string) => fakeFetch({ [origin]: { status: 403, body: fixture('cloudflare.html') } })
  const steps = (chrome: ReturnType<typeof fakeChrome>) => chrome.calls.map((c) => `${c.name} ${c.input.action ?? ''}`.trim())
  const evals = (chrome: ReturnType<typeof fakeChrome>) => chrome.calls.filter((c) => c.name === 'browser_eval').length

  it("a marketplace search on a long page: the page's text stays in Chrome, so 50 listings come back in two steps", async () => {
    const url = 'https://www.karrotmarket.com/ca/buy-sell/all/?search=bike'
    const items = Array.from({ length: 50 }, (_, i) => ({
      '@type': 'ListItem',
      item: { '@type': 'Product', name: `bike ${i} ${words(8)}`, description: words(40), url: `https://www.karrotmarket.com/ca/buy-sell/item${i}abcdef/`, offers: { price: String(10 + i), priceCurrency: 'CAD' } },
    }))
    const page = `<html><head><title>bike</title><script type="application/ld+json">${JSON.stringify({ '@type': 'ItemList', itemListElement: items })}</script></head><body><main>${longText(800)}</main></body></html>`
    const chrome = fakeChrome({ [url]: page }, { tabs: [{ url: 'https://example.com/', yours: true }] })
    const post = await readLink(url, ON, deps(blocked('https://www.karrotmarket.com/'), route(chrome)))
    expect(post.listings).toHaveLength(50)
    expect(post.listings![49]).toMatchObject({ title: expect.stringMatching(/^bike 49 /), description: items[49]!.item.description, price: 'CA$59' })
    // It took 13 browser_eval calls (18 steps) when the page's text came along.
    expect(steps(chrome)).toEqual(['browser_tabs list', 'browser_open', 'browser_eval', 'browser_eval', 'browser_tabs list', 'browser_tabs close', 'browser_tabs switch'])
  })

  it("a long page read as text: gzipped, in a third as many parts, each under Browser's 8,000 characters, its text the same", async () => {
    const url = 'https://news.example.com/story'
    const page = `<html><head><title>Long</title></head><body><main>${longText(1000)}</main></body></html>`
    const chrome = fakeChrome({ [url]: page })
    const post = await readLink(url, ON, deps(blocked('https://news.example.com/'), route(chrome)))
    const plain = extractPage(parseHTML(page).document as unknown as Document, url, { site: 'web', listing: false, textMax: 60_000, maxListings: 50 })
    expect(post.text).toBe(plain.text)
    expect(post.text).toHaveLength(60_000)
    // It took 9 browser_eval calls (14 steps) as plain JSON.
    expect(evals(chrome)).toBeLessThanOrEqual(5)
    for (const result of chrome.results) {
      expect(result.length).toBeLessThanOrEqual(8000)
      expect(JSON.parse(result)).toMatchObject({ gzip: true })
    }
    expect(chrome.tabs).toEqual([])
  })

  it("a page that can't gzip hands its result back as plain JSON parts, the same", async () => {
    const url = 'https://news.example.com/story'
    const page = `<html><head><title>Long</title></head><body><main>${longText(300)}</main></body></html>`
    const chrome = fakeChrome({ [url]: page })
    vi.stubGlobal('CompressionStream', undefined)
    try {
      const post = await readLink(url, ON, deps(blocked('https://news.example.com/'), route(chrome)))
      const plain = extractPage(parseHTML(page).document as unknown as Document, url, { site: 'web', listing: false, textMax: 60_000, maxListings: 50 })
      expect(post.text).toBe(plain.text)
    } finally {
      vi.unstubAllGlobals()
    }
    expect(evals(chrome)).toBeGreaterThan(1)
    for (const result of chrome.results) {
      expect(result.length).toBeLessThanOrEqual(8000)
      expect(JSON.parse(result).gzip).toBeUndefined()
    }
    expect(chrome.tabs).toEqual([])
  })

  it("a small listing takes one browser_eval and six steps in all", async () => {
    const url = 'https://www.facebook.com/marketplace/item/880000000000001/'
    const chrome = fakeChrome({ [url]: fixture('facebook-listing.html') }, { tabs: [{ url: 'https://example.com/', yours: true }] })
    const fetchImpl = fakeFetch({ 'https://www.facebook.com/': { status: 400, body: '<html><body>Error</body></html>' } })
    await readLink(url, ON, deps(fetchImpl, route(chrome)))
    expect(steps(chrome)).toEqual(['browser_tabs list', 'browser_open', 'browser_eval', 'browser_tabs list', 'browser_tabs close', 'browser_tabs switch'])
    expect(JSON.parse(chrome.results[0]!).gzip).toBeUndefined()
  })

  // The minified per-site extractor finds what extractPage finds, on every site's pages.
  const pages: [string, string, string, boolean][] = [
    ['kijiji-listing.html', 'https://www.kijiji.ca/v-road-bike/hamilton/steel-road-bike/1700000001', 'kijiji', true],
    ['kijiji-search.html', 'https://www.kijiji.ca/b-canada/road-bike/k0l0', 'kijiji', false],
    ['karrot-listing.html', 'https://www.karrotmarket.com/ca/buy-sell/gh78ij90kl12/', 'karrot', true],
    ['karrot-search.html', 'https://www.karrotmarket.com/ca/buy-sell/all/?search=bike', 'karrot', false],
    ['daangn-listing.html', 'https://www.daangn.com/kr/buy-sell/%EC%A0%91%EC%9D%B4%EC%8B%9D-%EC%9E%90%EC%A0%84%EA%B1%B0-ab1cd2ef3/', 'karrot', true],
    ['ebay-listing.html', 'https://www.ebay.com/itm/226000000001', 'ebay', true],
    ['ebay-search.html', 'https://www.ebay.com/sch/i.html?_nkw=road+bike', 'ebay', false],
    ['facebook-listing.html', 'https://www.facebook.com/marketplace/item/880000000000001/', 'facebook', true],
    ['facebook-search.html', 'https://www.facebook.com/marketplace/toronto/search/?query=road%20bike', 'facebook', false],
    ['facebook-search-dom.html', 'https://www.facebook.com/marketplace/toronto/search/?query=road%20bike', 'facebook', false],
    ['facebook-login.html', 'https://www.facebook.com/marketplace/item/1/', 'facebook', true],
    ['article.html', 'https://news.example.com/story', 'web', false],
  ]
  for (const [name, href, site, listing] of pages)
    it(`the ${site} page script reads ${name} as extractPage does`, () => {
      const options = { site, listing, textMax: 60_000, maxListings: 50 }
      const doc = () => parseHTML(fixture(name)).document as unknown as Document
      const built = new Function(`return (${extractorFor(site)})`)() as typeof extractPage
      expect(built(doc(), href, options)).toEqual(extractPage(doc(), href, options))
    })
})

describe('the tool', () => {
  it('asks Browser through host.callTool for the chat that called it, and the setting is one switch that needs Browser', async () => {
    const url = 'https://www.ebay.com/itm/226000000001'
    const chrome = fakeChrome({ [url]: fixture('ebay-listing.html') })
    const asked: string[] = []
    const extension = createLinkReader({ fetch: fakeFetch({ 'https://www.ebay.com/': { status: 403, body: fixture('ebay-blocked.html') }, 'https://itm.ebaydesc.com/': { body: fixture('ebay-description.html') } }) })
    const setting = extension.settings!.find((s) => s.key === 'useBrowser')!
    expect(setting).toMatchObject({ label: 'Use Browser for pages that need sign-in', type: 'boolean', default: true, requires: 'browser' })
    const root = mkdtempSync(join(tmpdir(), 'link-reader-tool-'))
    cleanups.push(root)
    const host = {
      storage: { dir: join(root, 'ext') },
      space: () => ({ id: 'space1' }),
      chatStorage: (id: string) => ({ dir: join(root, 'chats', id) }),
      run: async () => ({ code: 1, stdout: '', stderr: '' }),
      extensionEnabled: (id: string) => id === 'browser',
      callTool: (chatId: string, name: string, input: Record<string, unknown>) => {
        asked.push(chatId)
        return chrome.call(name, input)
      },
    }
    const tool = extension.tools!.find((t) => t.name === TOOL)!
    const result = (await tool.run({ url }, { caller: { id: 'chat7', name: 'c', engine: 'fake', worker: false }, values: { transcribe: true, useBrowser: true }, host: host as never })) as { isError?: boolean; content: { text?: string }[] }
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toMatch(/^Read https:\/\/www\.ebay\.com\/itm\/226000000001 \(eBay listing\)\nTitle: Trek Domane road bike 56cm\n\nPrice: \$650/)
    expect(result.content[0]!.text).toContain("The seller's description is on its own page: https://itm.ebaydesc.com/itmdesc/226000000001?t=0")
    expect(new Set(asked)).toEqual(new Set(['chat7']))
  })
})
