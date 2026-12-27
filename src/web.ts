// Plain web pages: one fetch from this computer to the site, and the readable text pulled out locally (Mozilla's
// Readability, the reader view's engine). No service sits in between.
import { Readability } from '@mozilla/readability'
import { parseHTML } from 'linkedom'
import { challengeOf, pageProblem, ReadError } from './honest.ts'
import { megabytes } from './plain.ts'
import type { Fetch } from './public-fetch.ts'

export const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15 KotharLinkReader/1.0'
export const MAX_PAGE_BYTES = 8 * 1024 * 1024
export const FETCH_TIMEOUT_MS = 25_000

export type Page = {
  url: string // where it ended up after redirects
  title?: string
  siteName?: string
  author?: string
  date?: string
  description?: string
  image?: string
  text: string
  contentType: string
}

export async function fetchPage(
  fetchImpl: Fetch,
  url: string,
  accept = 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; finalUrl: string; contentType: string; body: string }> {
  let response: Response
  try {
    response = await fetchImpl(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { 'user-agent': USER_AGENT, accept, 'accept-language': 'en-US,en;q=0.9', ...extraHeaders },
    })
  } catch (error) {
    if (error instanceof ReadError) throw error
    const cause = (error as { cause?: { code?: string } }).cause?.code
    if ((error as Error).name === 'TimeoutError') throw new ReadError('failed', `the site didn't answer within ${FETCH_TIMEOUT_MS / 1000} seconds`)
    if (cause === 'ENOTFOUND' || cause === 'EAI_AGAIN') throw new ReadError('not-found', `${new URL(url).hostname} doesn't exist or this computer is offline`)
    throw new ReadError('failed', `couldn't reach the site (${(error as Error).message}${cause ? `, ${cause}` : ''})`)
  }
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  const length = Number(response.headers.get('content-length')) || 0
  if (length > MAX_PAGE_BYTES) throw new ReadError('unsupported', `the page is ${megabytes(length)}, too big to read`)
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length > MAX_PAGE_BYTES) throw new ReadError('unsupported', `the page is over ${megabytes(MAX_PAGE_BYTES)}, too big to read`)
  return { status: response.status, finalUrl: response.url || url, contentType, body: buffer.toString('utf8') }
}

const meta = (doc: Document, ...names: string[]) => {
  for (const name of names) {
    const el = doc.querySelector(`meta[property="${name}"], meta[name="${name}"], meta[itemprop="${name}"]`)
    const value = el?.getAttribute('content')?.trim()
    if (value) return value
  }
  return undefined
}

type LdNode = Record<string, unknown>
function jsonLd(doc: Document): LdNode[] {
  const nodes: LdNode[] = []
  for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const data = JSON.parse(script.textContent ?? '') as unknown
      const queue = Array.isArray(data) ? data : [data]
      for (const item of queue) {
        if (!item || typeof item !== 'object') continue
        nodes.push(item as LdNode)
        const graph = (item as LdNode)['@graph']
        if (Array.isArray(graph)) nodes.push(...(graph.filter((g) => g && typeof g === 'object') as LdNode[]))
      }
    } catch {}
  }
  return nodes
}

const nameOf = (value: unknown): string | undefined => {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(nameOf).filter(Boolean).join(', ') || undefined
  if (value && typeof value === 'object' && typeof (value as LdNode).name === 'string') return (value as LdNode).name as string
  return undefined
}

const BLOCKS = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'BLOCKQUOTE', 'PRE', 'TABLE', 'TR', 'UL', 'OL', 'FIGURE', 'FIGCAPTION', 'HEADER', 'FOOTER', 'ASIDE', 'MAIN', 'DL', 'DD', 'DT', 'HR'])

// Text of a fragment, keeping paragraphs, headings as "#" lines and list items as "- " lines.
export function textOf(node: Node): string {
  const out: string[] = []
  const walk = (n: Node) => {
    if (n.nodeType === 3) {
      out.push((n.textContent ?? '').replace(/\s+/g, ' '))
      return
    }
    if (n.nodeType !== 1) return
    const el = n as Element
    const tag = el.tagName
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || tag === 'SVG') return
    if (tag === 'BR') return void out.push('\n')
    const heading = /^H([1-6])$/.exec(tag)
    if (heading) out.push(`\n\n${'#'.repeat(Number(heading[1]))} `)
    else if (tag === 'LI') out.push('\n- ')
    else if (BLOCKS.has(tag)) out.push('\n\n')
    if (tag === 'IMG') {
      const alt = el.getAttribute('alt')?.trim()
      if (alt) out.push(`[picture: ${alt}]`)
    }
    for (const child of el.childNodes) walk(child)
    if (heading || BLOCKS.has(tag)) out.push('\n\n')
  }
  walk(node)
  return out
    .join('')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^(- |#+ )$/gm, '')
    .trim()
}

export function readHtml(html: string, url: string): Omit<Page, 'contentType'> {
  const { document } = parseHTML(html)
  const doc = document as unknown as Document
  const ld = jsonLd(doc)
  const article = ld.find((n) => /Article|Posting|Report|BlogPosting|NewsArticle|WebPage/.test(String(n['@type'])))
  const title = meta(doc, 'og:title', 'twitter:title') ?? doc.querySelector('title')?.textContent?.trim() ?? undefined
  const info = {
    url,
    title,
    siteName: meta(doc, 'og:site_name', 'application-name'),
    author: meta(doc, 'author', 'article:author', 'parsely-author') ?? nameOf(article?.author),
    date: meta(doc, 'article:published_time', 'datePublished', 'date', 'pubdate', 'og:updated_time') ?? (typeof article?.datePublished === 'string' ? article.datePublished : undefined),
    description: meta(doc, 'og:description', 'description', 'twitter:description'),
    image: meta(doc, 'og:image', 'twitter:image'),
  }
  let text = ''
  try {
    // Readability changes the document it reads, so it gets a copy of its own.
    const parsed = new Readability(parseHTML(html).document as unknown as Document, { charThreshold: 200 }).parse()
    if (parsed?.content) {
      const { document: fragment } = parseHTML(`<!doctype html><html><body>${parsed.content}</body></html>`)
      text = textOf(fragment.body as unknown as Node)
    }
  } catch {}
  // Readability found no article (a home page, a list): the body's text, without menus and footers.
  if (text.length < 200) {
    for (const el of doc.querySelectorAll('nav, header, footer, aside, script, style, noscript, form, [role="navigation"], [aria-hidden="true"]')) el.remove()
    const body = doc.querySelector('main') ?? doc.querySelector('body')
    const whole = body ? textOf(body as Node) : ''
    if (whole.length > text.length) text = whole
  }
  return { ...info, text }
}

// A page that's only a shell for its JavaScript: next to no text, but scripts that would fill it.
export function needsBrowser(html: string, text: string): boolean {
  if (text.length >= 200) return false
  const scripts = (html.match(/<script\b/gi) ?? []).length
  return scripts >= 3 || /<div id="(?:root|app|__next|__nuxt)"[^>]*>\s*<\/div>/i.test(html) || /<noscript>[^<]*(?:javascript|enable)/i.test(html)
}

export async function readWebPage(fetchImpl: Fetch, url: string): Promise<Page> {
  const { status, finalUrl, contentType, body } = await fetchPage(fetchImpl, url)
  if (contentType.includes('application/pdf')) throw new ReadError('unsupported', 'the link is a PDF; Link Reader reads web pages, not PDFs')
  if (/^(image|video|audio)\//.test(contentType)) throw new ReadError('unsupported', `the link is a file (${contentType.split(';')[0]}), not a page`)
  if (contentType.includes('text/plain') || contentType.includes('markdown') || contentType.includes('json')) {
    const problem = pageProblem({ status, finalUrl, text: body })
    if (problem) throw problem
    return { url: finalUrl, text: body.trim(), contentType }
  }
  const challenge = challengeOf(body)
  if (challenge) throw challenge
  const page = readHtml(body, finalUrl)
  const problem = pageProblem({ status, finalUrl, title: page.title, text: page.text })
  if (problem?.kind === 'empty' && needsBrowser(body, page.text))
    throw new ReadError('browser', 'the page is only a shell that JavaScript fills in, so a plain fetch gets no content')
  if (problem) throw problem
  if (needsBrowser(body, page.text)) throw new ReadError('browser', 'the page is only a shell that JavaScript fills in, so a plain fetch gets almost no content')
  return { ...page, contentType }
}
