// Marketplace listings (Facebook Marketplace, Karrot, Kijiji, eBay), and any page a plain read can't get, read in the
// user's own Chrome through Kothar's Browser.
//
// A marketplace link is read with one plain fetch first, the fast way: a listing's or a search page's details come
// from the page's own data (extract.ts). When that fetch hits a sign-in, a bot check or a page that needs JavaScript,
// and the user has Browser connected with the setting on, the same extractor runs in a background tab of their Chrome,
// where they're signed in. Otherwise the read fails and says why, and what would make it work.
import { parseHTML } from 'linkedom'
import { NOT_CONNECTED, readInBrowser, type BrowserRoute } from './browser.ts'
import { extractPage, type Extracted, type Listing } from './extract.ts'
import { challengeOf, pageProblem, ReadError, type FailureKind } from './honest.ts'
import type { Fetch } from './public-fetch.ts'
import { digits } from './plain.ts'
import type { Post } from './reader.ts'
import { isMarket, listingIdOf, SITE_NAMES, type MarketSite, type Site } from './sites.ts'
import { fetchPage, readHtml, textOf } from './web.ts'

export const MAX_LISTINGS = 50
export const BROWSER_TEXT_MAX = 60_000
export const SETTING_LABEL = 'Use Browser for pages that need sign-in'
// What a browser sends for a link typed or pasted in. Facebook Marketplace answers 400 without it, and its page with
// the listings with it; instagr.am answers its short links the same way. Only for those, so other sites' reads stay as tested
// (Instagram's embed page changes with it).
export const NAVIGATION_HEADERS: Readonly<Record<string, string>> = { 'sec-fetch-site': 'none' }

// The failures worth a second try in the user's Chrome: what a signed-in, real browser gets past.
export const BROWSER_HELPS: ReadonlySet<FailureKind> = new Set(['blocked', 'login', 'browser', 'empty', 'rate-limited'])

const optionsFor = (site: Site, listing: boolean, textMax: number) => ({ site, listing, textMax, maxListings: MAX_LISTINGS })

function postOf(site: MarketSite, url: URL, id: string, got: Extracted, notes: string[]): Post {
  const one = got.listing
  return {
    site,
    url: url.href,
    id,
    kind: one ? 'listing' : 'listings',
    title: one?.title ?? got.title,
    ...(one ? { listing: one } : { listings: got.listings }),
    counts: {},
    pictures: [],
    notes,
  }
}

// What a marketplace page is, from a plain fetch: its listing or listings, or a ReadError saying why there are none.
export async function readMarketplace(fetchImpl: Fetch, url: URL, site: MarketSite, id: string): Promise<Post> {
  const isListing = listingIdOf(url, site) !== undefined
  const { status, finalUrl, body } = await fetchPage(fetchImpl, url.href, undefined, NAVIGATION_HEADERS)
  const name = SITE_NAMES[site]
  const challenge = challengeOf(body)
  if (challenge) throw challenge
  if (status === 404 || status === 410) throw new ReadError('not-found', `${name} answered ${status}: the ${isListing ? 'listing' : 'page'} isn't there`)
  if (status === 429) throw new ReadError('rate-limited', `${name} answered 429 Too Many Requests`)
  // Marketplaces answer a reader that isn't signed in with 400 (Facebook) or 403 (eBay) and an error page.
  if (status >= 400 && status < 500) throw new ReadError('blocked', `${name} answered ${status} to a reader that isn't signed in`)
  const { document } = parseHTML(body)
  const got = extractPage(document as unknown as Document, finalUrl, optionsFor(site, isListing, 2000))
  if (got.listing || got.listings.length) {
    const notes: string[] = []
    if (got.listing && site === 'ebay') await ebayDescription(fetchImpl, got, notes)
    if (!isListing && got.listings.length >= MAX_LISTINGS) notes.push(`Only the first ${MAX_LISTINGS} listings are shown.`)
    if (finalUrl !== url.href) notes.push(`Redirected to ${finalUrl}`)
    return postOf(site, url, id, got, notes)
  }
  const page = readHtml(body, finalUrl)
  throw (
    (got.login ? new ReadError('login', `${name} shows this only to people signed in`) : undefined) ??
    pageProblem({ status, finalUrl, title: page.title, text: page.text }) ??
    new ReadError('browser', `the page came without its ${isListing ? 'listing' : 'listings'}: ${name} fills ${isListing ? 'it' : 'them'} in with JavaScript`)
  )
}

// eBay keeps a listing's description in a frame of its own, on another address; one more fetch, and none if it fails.
async function ebayDescription(fetchImpl: Fetch, got: Extracted, notes: string[]) {
  if (!got.listing || got.listing.description || !got.descriptionFrame) return
  try {
    const frame = await fetchPage(fetchImpl, got.descriptionFrame)
    const text = frame.status < 400 ? textOf(parseHTML(frame.body).document.body as unknown as Node) : ''
    if (text) got.listing.description = text
    else notes.push(`The seller's description is on its own page, which didn't load: ${got.descriptionFrame}`)
  } catch {
    notes.push(`The seller's description is on its own page, which didn't load: ${got.descriptionFrame}`)
  }
}

// After a plain read failed with cause: the same link in the user's Chrome, if they let Link Reader, or the failure
// with what would make it work.
export async function readViaBrowser(route: BrowserRoute | undefined, url: URL, site: Site, id: string, cause: ReadError): Promise<Post> {
  if (!route) throw cause
  const why = cause.message.replace(/\.$/, '')
  if (!route.on) throw new ReadError(cause.kind, `${why}. Reading it in your own Chrome is off in Link Reader's settings (${SETTING_LABEL})`)
  if (!route.connected()) throw new ReadError('needs-browser', `${why}. ${NOT_CONNECTED}`)
  const market = isMarket(site)
  const isListing = market && listingIdOf(url, site) !== undefined
  let got: Extracted
  try {
    // A marketplace page's text is used only when its listings weren't found, so it comes back only then.
    got = await readInBrowser(route, url.href, optionsFor(site, isListing, BROWSER_TEXT_MAX), !market)
  } catch (error) {
    const failure = error instanceof ReadError ? error : new ReadError('failed', (error as Error).message)
    throw new ReadError(failure.kind, `${why}, and reading it in your Chrome failed too: ${failure.message.replace(/\.$/, '')}`)
  }
  // Chrome follows redirects by itself, so where it ended up is checked after, and nothing of a private page is kept.
  if (route.isPublic && URL.canParse(got.url) && !(await route.isPublic(new URL(got.url)))) throw new ReadError('unsupported', `the link led your Chrome to ${new URL(got.url).host}, which isn't a public address. Link Reader reads the public web only`)
  const host = url.hostname.replace(/^www\./, '')
  const note = `Read in your own Chrome through Kothar's Browser, because a plain read failed: ${why}.`
  if (got.login) throw new ReadError('login', `${host} showed its sign-in page in your Chrome too: sign in to ${host} in Chrome, then read the link again`)
  if (market && (got.listing || got.listings.length)) {
    const notes = [note]
    if (!isListing && got.listings.length >= MAX_LISTINGS) notes.push(`Only the first ${MAX_LISTINGS} listings are shown.`)
    if (got.listing && site === 'ebay' && !got.listing.description && got.descriptionFrame) notes.push(`The seller's description is on its own page: ${got.descriptionFrame}`)
    return postOf(site, url, id, got, notes)
  }
  const problem = pageProblem({ status: 200, finalUrl: got.url, title: got.title, text: got.text })
  if (problem) throw new ReadError(problem.kind, `${why}, and in your Chrome too: ${problem.message}`)
  const notes = [note]
  if (market) notes.push(`Couldn't find ${isListing ? "the listing's details" : 'listings'} on the page, so this is its text.`)
  if (got.text.length >= BROWSER_TEXT_MAX) notes.push(`The page's text was cut at ${digits(BROWSER_TEXT_MAX)} characters.`)
  if (got.url !== url.href) notes.push(`Ended up at ${got.url}`)
  return { site, url: url.href, id, kind: 'page', title: got.title, caption: got.description, counts: {}, text: got.text, pictures: [], notes }
}

export type { Listing }
