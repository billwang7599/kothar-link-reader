// Which site a link is on, the id a read is kept under, and refusing links that aren't public web addresses.
import { createHash } from 'node:crypto'
import { ReadError } from './honest.ts'

export type Site = 'youtube' | 'instagram' | 'tiktok' | 'x' | 'reddit' | MarketSite | 'web'
export type MarketSite = 'facebook' | 'karrot' | 'kijiji' | 'ebay'

export const SITE_NAMES: Record<Site, string> = {
  youtube: 'YouTube',
  instagram: 'Instagram',
  tiktok: 'TikTok',
  x: 'X',
  reddit: 'Reddit',
  facebook: 'Facebook Marketplace',
  karrot: 'Karrot',
  kijiji: 'Kijiji',
  ebay: 'eBay',
  web: 'Web page',
}

const hostIs = (name: string, ...domains: string[]) => domains.some((d) => name === d || name.endsWith(`.${d}`))

export function siteOf(url: URL): Site {
  const name = url.hostname.toLowerCase()
  if (hostIs(name, 'youtube.com', 'youtu.be', 'youtube-nocookie.com')) return 'youtube'
  if (hostIs(name, 'instagram.com', 'instagr.am')) return 'instagram'
  if (hostIs(name, 'tiktok.com')) return 'tiktok'
  if (hostIs(name, 'x.com', 'twitter.com')) return 'x'
  if (hostIs(name, 'reddit.com', 'redd.it')) return 'reddit'
  if (hostIs(name, 'facebook.com', 'fb.com') && /^\/marketplace(?:\/|$)/.test(url.pathname)) return 'facebook'
  if (hostIs(name, 'daangn.com', 'karrotmarket.com')) return 'karrot'
  if (hostIs(name, 'kijiji.ca')) return 'kijiji'
  if (/(?:^|\.)ebay\.(?:com|ca|co\.uk|com\.au|de|fr|it|es|ie|at|ch|nl|be|pl|com\.sg|com\.my|ph|com\.hk|in)$/.test(name)) return 'ebay'
  return 'web'
}

export const isMarket = (site: Site): site is MarketSite => site === 'facebook' || site === 'karrot' || site === 'kijiji' || site === 'ebay'

// The id of the one listing a marketplace link is to, or undefined for a search or category page.
export function listingIdOf(url: URL, site: MarketSite): string | undefined {
  const path = url.pathname
  if (site === 'facebook') return path.match(/^\/marketplace\/item\/(\d+)/)?.[1]
  if (site === 'ebay') return path.match(/^\/itm\/(?:[^/]+\/)?(\d{6,})/)?.[1]
  if (site === 'kijiji') return path.match(/^\/v-[^?#]*\/(\d{6,})\/?$/)?.[1]
  // Karrot: /articles/123 (daangn's older links), or /<country>/buy-sell/<slug-id>/ (a category is a word, an id has digits)
  return path.match(/\/articles\/(\d+)/)?.[1] ?? path.match(/^\/[a-z]{2}\/buy-sell\/(?:[^/]*-)?([a-z0-9]*\d[a-z0-9]*)\/?$/)?.[1]
}

// Private, loopback and link-local addresses: Link Reader reads the public web only.
function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true
  if (h === '::1' || h === '::' || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe80:/.test(h)) return true
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!v4) return !h.includes('.') && !h.includes(':')
  const [a, b] = [Number(v4[1]), Number(v4[2])]
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
}

export function parseLink(input: string): URL {
  const text = input.trim()
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`)
  } catch {
    throw new ReadError('unsupported', `"${text}" isn't a link.`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ReadError('unsupported', `Only http and https links can be read, not ${url.protocol}`)
  if (url.username || url.password) throw new ReadError('unsupported', 'Links with a user name or password in them are refused: Link Reader reads public content only.')
  if (isPrivateHost(url.hostname)) throw new ReadError('unsupported', `${url.hostname} isn't a public address. Link Reader reads the public web only.`)
  return url
}

const safe = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)

// The id a read is kept under in the space's folder: the site and the post's own id when the link has one, else a hash
// of the link, so reading the same link again replaces the same folder.
export function readIdOf(url: URL, site: Site): string {
  const path = url.pathname
  let id: string | undefined
  if (site === 'youtube') id = url.searchParams.get('v') ?? path.match(/^\/(?:shorts|live|embed)\/([^/?#]+)/)?.[1] ?? (url.hostname.endsWith('youtu.be') ? path.slice(1) : undefined)
  else if (site === 'instagram') id = path.match(/^\/(?:[^/]+\/)?(?:p|reel|reels|tv)\/([^/?#]+)/)?.[1]
  else if (site === 'tiktok') id = path.match(/\/(?:video|photo)\/(\d+)/)?.[1]
  else if (site === 'x') id = path.match(/\/status(?:es)?\/(\d+)/)?.[1]
  else if (site === 'reddit') id = path.match(/\/comments\/([a-z0-9]+)/i)?.[1] ?? (url.hostname.endsWith('redd.it') ? path.slice(1) : undefined)
  else if (isMarket(site)) id = listingIdOf(url, site)
  const own = id && safe(id)
  if (own) return `${site}-${own}`
  const hash = createHash('sha256').update(url.href).digest('hex').slice(0, 12)
  return `${site}-${safe(url.hostname.replace(/^www\./, '').replace(/\./g, '-')).slice(0, 40)}-${hash}`
}

export function instagramCode(url: URL): string | undefined {
  return url.pathname.match(/^\/(?:[^/]+\/)?(?:p|reel|reels|tv)\/([^/?#]+)/)?.[1]
}
