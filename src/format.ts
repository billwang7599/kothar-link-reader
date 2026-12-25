// What the agent reads back: the post's details in labelled lines, then its text, transcript and pictures. Long text is
// cut in the reply and kept whole in the read's folder.
import { SITE_NAMES } from './sites.ts'
import type { Counts, Post } from './reader.ts'
import type { Listing } from './extract.ts'

export const INLINE_TEXT_MAX = 40_000

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

export function countsText(counts: Counts): string | undefined {
  const parts = [
    counts.views !== undefined && plural(counts.views, 'view', 'views'),
    counts.likes !== undefined && plural(counts.likes, 'like', 'likes'),
    counts.score !== undefined && plural(counts.score, 'point', 'points'),
    counts.comments !== undefined && plural(counts.comments, 'comment', 'comments'),
    counts.shares !== undefined && plural(counts.shares, 'share', 'shares'),
  ].filter(Boolean)
  return parts.length ? parts.join(', ') : undefined
}

export function kindText(post: Post): string {
  const site = SITE_NAMES[post.site]
  if (post.kind === 'page') return site
  if (post.kind === 'listing') return `${site} listing`
  if (post.kind === 'listings') return `${site} search: ${plural(post.listings?.length ?? 0, 'listing', 'listings')}`
  if (post.kind === 'video') return `${site} video`
  if (post.items) return `${site} carousel of ${plural(post.items, 'item', 'items')}`
  if (post.kind === 'pictures') return `${site} picture post`
  return `${site} post`
}

const duration = (s: number) => {
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = Math.round(s % 60)
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`
}

const SOURCE = { captions: "the uploader's captions", 'auto-captions': "the site's automatic captions", whisper: 'Whisper, transcribed on this computer' }

const cut = (text: string, max: number, file: string) =>
  text.length <= max ? text : `${text.slice(0, max).replace(/\s+\S*$/, '')}\n[… cut at ${max.toLocaleString('en-US')} of ${text.length.toLocaleString('en-US')} characters; the whole text is in ${file}]`

const dateOf = (value: string) => value.replace(/T00:00:00(?:\.000)?Z$/, '').replace(/\.\d{3}Z$/, 'Z')

// One listing's details, in labelled lines; its description, cut to max.
export function listingText(listing: Listing, max: number, file: string): string {
  return [
    listing.price && `Price: ${listing.price}`,
    listing.condition && `Condition: ${listing.condition}`,
    listing.location && `Location: ${listing.location}`,
    listing.seller && `Seller: ${listing.seller}`,
    listing.posted && `Posted: ${dateOf(listing.posted)}`,
    listing.description && `Description:\n${cut(listing.description, max, file)}`,
    listing.photos.length && `Photos (${listing.photos.length}, not downloaded):\n${listing.photos.map((p) => `- ${p}`).join('\n')}`,
  ]
    .filter(Boolean)
    .join('\n')
}

// A search page's listings, one short block each.
export function listingsText(listings: Listing[]): string {
  return listings
    .map((l, i) => {
      const facts = [l.price, l.condition, l.location, l.seller && `seller ${l.seller}`, l.posted && `posted ${dateOf(l.posted)}`].filter(Boolean).join(' · ')
      const description = l.description ? `\n   ${l.description.slice(0, 300)}${l.description.length > 300 ? '…' : ''}` : ''
      return `${i + 1}. ${l.title}${facts ? ` — ${facts}` : ''}${l.url ? `\n   ${l.url}` : ''}${l.photos[0] ? `\n   Photo: ${l.photos[0]}` : ''}${description}`
    })
    .join('\n')
}

// The full record (whole text) and the reply (long text cut). dir: the read's folder.
export function formatPost(post: Post, dir: string, max = INLINE_TEXT_MAX): { full: string; reply: string } {
  const head = [
    `Read ${post.url} (${kindText(post)})`,
    post.title && `Title: ${post.title}`,
    (post.author || post.handle) && `Posted by: ${[post.author, post.handle && `(${post.handle.startsWith('r/') || post.handle.startsWith('@') ? post.handle : `@${post.handle}`})`].filter(Boolean).join(' ')}`,
    post.date && `Date: ${post.date.replace(/T00:00:00\.000Z$/, '').replace(/\.\d{3}Z$/, 'Z')}`,
    countsText(post.counts) && `Counts: ${countsText(post.counts)}`,
    post.durationSeconds && `Length: ${duration(post.durationSeconds)}`,
  ].filter(Boolean) as string[]
  const textFile = `${dir}/read.md`
  const sections = (limit: number) => {
    const out: string[] = []
    if (post.listing) out.push(listingText(post.listing, limit, textFile))
    if (post.listings) out.push(post.listings.length ? `Listings:\n${listingsText(post.listings)}` : 'No listings on the page.')
    if (post.caption) out.push(`${post.kind === 'page' ? 'Description' : 'Caption'}:\n${post.caption}`)
    if (post.text) out.push(`${post.kind === 'page' ? 'Text' : 'Post text'}:\n${cut(post.text, limit, textFile)}`)
    if (post.transcript) out.push(`Transcript (${SOURCE[post.transcript.source]}${post.transcript.language ? `, ${post.transcript.language}` : ''}):\n${cut(post.transcript.text, limit, textFile)}`)
    if (post.comments?.length) out.push(`Top comments:\n${post.comments.map((c) => `- ${c.author ? `${c.author}` : 'someone'}${c.score !== undefined ? ` (${c.score})` : ''}: ${c.text.replace(/\s+/g, ' ').slice(0, 600)}`).join('\n')}`)
    if (post.pictures.length) out.push(`Pictures (${post.pictures.length}), saved in this space's folder, where you can open them:\n${post.pictures.map((p) => `- ${p}`).join('\n')}`)
    if (post.notes.length) out.push(`Notes:\n${post.notes.map((n) => `- ${n}`).join('\n')}`)
    return out
  }
  const full = [head.join('\n'), ...sections(Number.MAX_SAFE_INTEGER)].join('\n\n')
  const reply = [head.join('\n'), ...sections(max), `Saved in ${dir}`].join('\n\n')
  return { full, reply }
}
