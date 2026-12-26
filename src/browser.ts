// Reading a page in the user's own Chrome, through Kothar's Browser, when a plain read can't: the page needs a sign-in,
// blocks automated readers, or needs JavaScript. Only Browser's public tools, called through host.callTool as the chat's
// agent would call them (Kothar lists each call in the chat's Activity, and Browser asks first if its settings say so):
// - browser_tabs list, to know which tabs were there before;
// - browser_open with newTab, a tab of its own in the background (Browser never brings Chrome forward);
// - browser_eval, which runs extractPage (extract.ts) in the page and hands back its result in parts, since one
//   browser_eval result is cut at 8,000 characters. Fewer parts are fewer steps: the page's text stays out when a
//   marketplace page's listings were found (nothing uses it then), and a result too big for one part comes back
//   gzipped (CompressionStream, in the page) and in base64, which JSON needn't escape. It waits for a page still
//   loading, and reads again, after a short wait in the page, one that came up blank or reloaded under it (a bot check);
// - browser_tabs close for each tab the read opened, and browser_tabs switch to give the chat back the tab it had.
// Link Reader never sees a password or a cookie: it reads what the page shows the user.
import { extractPage, type ExtractOptions, type Extracted } from './extract.ts'
import { pageProblem, ReadError } from './honest.ts'

// One call to one of Browser's tools for the chat that asked for the read.
export type CallTool = (name: string, input: Record<string, unknown>) => Promise<unknown>

export type BrowserRoute = {
  on: boolean // the setting: Use Browser for pages that need sign-in
  connected: () => boolean // Browser is on in Kothar (host.extensionEnabled('browser'))
  call: CallTool
  isPublic?: (url: URL) => Promise<boolean> // whether where Chrome ended up is on the public web (public-fetch.ts)
}

export const BROWSER_SETTINGS_PATH = 'Settings → Browser'
// Browser cuts a browser_eval result (its JSON) longer than this.
export const EVAL_RESULT_CHARS = 8_000
// Each part of the page's result, as JSON, stays this far under it.
export const PART_CHARS = 7_900
// The most a page's result may be, in characters of JSON (before it's gzipped).
export const MAX_RESULT_CHARS = 400_000
// Browser hands back a page that's still streaming in after a few seconds (a big eBay search), so the script first waits
// for the document to be parsed, this long at most. And a bot check that Chrome passes by itself (daangn.com's AWS WAF,
// Cloudflare's) reloads into the real page a moment after it opens: a read that found nothing at all or only the check,
// or that the reload cut short, is tried again after a SETTLE_MS wait in the page, SETTLE_TRIES times in all.
export const PARSED_WAIT_MS = 15_000
export const SETTLE_TRIES = 5
export const SETTLE_MS = 1_000
export const WAIT_SCRIPT = `new Promise(r=>setTimeout(r,${SETTLE_MS}))`

// The extractor as the page script carries it: built per site and minified (scripts/page-scripts.mjs, given by
// build.mjs and vitest.config.ts), else extractPage's own source.
declare const LINK_READER_PAGE_SCRIPTS: string | undefined // JSON: the script by site
const BUILT: Record<string, string> | undefined = typeof LINK_READER_PAGE_SCRIPTS === 'string' ? JSON.parse(LINK_READER_PAGE_SCRIPTS) : undefined
export const extractorFor = (site: string): string =>
  (BUILT && (Object.hasOwn(BUILT, site) ? BUILT[site] : BUILT['*'])) ?? extractPage.toString()

const textOf = (result: unknown): string => {
  if (typeof result === 'string') return result
  const content = (result as { content?: { type: string; text?: string }[] } | undefined)?.content
  if (Array.isArray(content)) return content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n')
  return result === undefined ? '' : JSON.stringify(result)
}

type Tab = { id: string; whose: 'yours' | 'other' | 'free' }
export function tabsOf(list: string): Tab[] {
  return list.split('\n').flatMap((line) => {
    const m = line.match(/^(t\d+): (\((yours|another chat's)\) )?/)
    return m ? [{ id: m[1]!, whose: m[3] === 'yours' ? 'yours' : m[3] ? 'other' : 'free' } as Tab] : []
  })
}

// The script browser_eval runs: extractPage on the page, its JSON kept in the page (gzipped and in base64 when it won't
// fit in one part), and the first part handed back. Later calls hand back the next part (partScript); the last one
// clears what was kept. withText false: the page's text only when no listing was found.
// Both are sent as written here, so they're kept short: s the start, r what's kept, e a part's end, n its size as JSON.
const KEPT = '__kotharLinkReader'
const PART =
  `function(s){const k=globalThis.${KEPT};if(!k||typeof k.r!=='string')return{gone:true};` +
  `const r=k.r,o=e=>({total:r.length,end:e,part:r.slice(s,e),gzip:k.gzip}),P=${PART_CHARS};let e=Math.min(r.length,s+P),n;` +
  `while(e>s+64&&(n=JSON.stringify(o(e)).length)>P)e=s+Math.max(64,Math.floor((e-s)*P/n)-32);` +
  `if(e>=r.length)delete globalThis.${KEPT};return o(e)}`
// r gzipped and in base64, or undefined where the page can't.
const GZIP =
  `async function(r){try{const d=new Blob([r]).stream().pipeThrough(new CompressionStream('gzip')).getReader();let s='';` +
  `for(let g;!(g=await d.read()).done;)for(let i=0;i<g.value.length;i+=32768)s+=String.fromCharCode.apply(null,g.value.subarray(i,i+32768));` +
  `return btoa(s)}catch{}}`
export function firstScript(options: ExtractOptions, withText = true): string {
  return [
    `if(document.readyState==='loading')await new Promise(r=>{const t=setTimeout(r,${PARSED_WAIT_MS});document.addEventListener('DOMContentLoaded',()=>{clearTimeout(t);r()},{once:true})})`,
    `const x=(${extractorFor(options.site)})(document,location.href,${JSON.stringify(options)})`,
    withText ? '' : `if(x.listing||x.listings.length)x.text=''`,
    `const r=JSON.stringify(x)`,
    `if(r.length>${MAX_RESULT_CHARS})return{tooBig:r.length}`,
    `const z=JSON.stringify(r).length>${PART_CHARS - 100}?await(${GZIP})(r):undefined`,
    `globalThis.${KEPT}=z?{r:z,gzip:true}:{r}`,
    `return(${PART})(0)`,
  ]
    .filter(Boolean)
    .join('\n')
}
export const partScript = (start: number) => `(${PART})(${start})`

type Part = { total?: number; end?: number; part?: string; gzip?: boolean; gone?: boolean; tooBig?: number }
const parsePart = (result: unknown): Part => {
  const first = textOf(result).split('\n')[0] ?? ''
  try {
    return JSON.parse(first) as Part
  } catch {
    throw new ReadError('failed', `Browser's answer wasn't readable (${first.slice(0, 200)})`)
  }
}

async function gunzip(base64: string): Promise<string> {
  const stream = new Blob([Buffer.from(base64, 'base64')]).stream().pipeThrough(new DecompressionStream('gzip'))
  const chunks: Uint8Array[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

async function pull(call: CallTool, options: ExtractOptions, withText: boolean): Promise<Extracted> {
  let got = parsePart(await call('browser_eval', { script: firstScript(options, withText) }))
  if (got.tooBig) throw new ReadError('unsupported', `the page is too big to read through Browser (${Math.round(got.tooBig / 1000)} thousand characters of details)`)
  const gzip = got.gzip === true
  let kept = ''
  for (let calls = 0; ; calls++) {
    if (got.gone || typeof got.part !== 'string' || typeof got.end !== 'number' || typeof got.total !== 'number') throw new ReadError('failed', 'the page changed while it was being read')
    kept += got.part
    if (got.end >= got.total) break
    if (calls > MAX_RESULT_CHARS / 1000) throw new ReadError('failed', 'Browser handed back the page in too many parts')
    got = parsePart(await call('browser_eval', { script: partScript(got.end) }))
  }
  let json = kept
  if (gzip) {
    try {
      json = await gunzip(kept)
    } catch (error) {
      throw new ReadError('failed', `Browser's answer wasn't readable (${(error as Error).message})`)
    }
  }
  return JSON.parse(json) as Extracted
}

// Nothing on the page yet (no listing, no text, no sign-in), or only a bot check, which Chrome may pass by itself.
const unsettled = (got: Extracted) =>
  !got.listing && !got.listings.length && !got.login && (!got.text.trim() || pageProblem({ status: 200, finalUrl: got.url, title: got.title, text: got.text })?.kind === 'blocked')
// Browser's answer when the page navigated (a bot check reloading it) while a script ran in it.
const navigated = (error: unknown) => !(error instanceof ReadError) && /navigated or closed|context was destroyed|Cannot find context/i.test(error instanceof Error ? error.message : String(error))

// pull, again after a wait while the page is blank, a bot check, or reloads under it (SETTLE_TRIES).
async function settled(call: CallTool, options: ExtractOptions, withText: boolean): Promise<Extracted> {
  for (let tries = 1; ; tries++) {
    let got: Extracted | undefined
    try {
      got = await pull(call, options, withText)
    } catch (error) {
      if (tries >= SETTLE_TRIES || !navigated(error)) throw error
    }
    if (got && (tries >= SETTLE_TRIES || !unsettled(got))) return got
    await call('browser_eval', { script: WAIT_SCRIPT }).catch(() => {})
  }
}

export const NOT_CONNECTED = `Link Reader can read pages like this in your own Chrome, where you're signed in, but Kothar's Browser isn't connected: connect it in ${BROWSER_SETTINGS_PATH}`

// Reads url in a background tab of the user's Chrome and closes it after, whatever happened.
// withText false: the page's text only when no listing was found.
export async function readInBrowser(route: BrowserRoute, url: string, options: ExtractOptions, withText = true): Promise<Extracted> {
  if (!route.connected()) throw new ReadError('needs-browser', NOT_CONNECTED)
  let before: Tab[]
  try {
    before = tabsOf(textOf(await route.call('browser_tabs', { action: 'list' })))
  } catch (error) {
    throw browserError(error)
  }
  const had = before.find((tab) => tab.whose === 'yours')?.id
  const known = new Set(before.map((tab) => tab.id))
  try {
    const opened = textOf(await route.call('browser_open', { url, newTab: true }))
    if (/^A dialog|dialog is open/i.test(opened)) throw new ReadError('browser', 'the page opened a dialog in Chrome instead of loading')
    return await settled(route.call, options, withText)
  } catch (error) {
    throw error instanceof ReadError ? error : browserError(error)
  } finally {
    // Every tab the read opened goes; the chat gets back the tab it had.
    const now = await route.call('browser_tabs', { action: 'list' }).then(textOf, () => '')
    for (const tab of tabsOf(now)) if (!known.has(tab.id) && tab.whose !== 'other') await route.call('browser_tabs', { action: 'close', tab: tab.id }).catch(() => {})
    if (had && tabsOf(now).find((tab) => tab.id === had)?.whose !== 'yours') await route.call('browser_tabs', { action: 'switch', tab: had }).catch(() => {})
  }
}

// What went wrong in Browser, in Link Reader's words. Kothar refuses a tool that isn't on for the chat ("No tool …").
export function browserError(error: unknown): ReadError {
  const message = error instanceof Error ? error.message : String(error)
  if (/^No tool "browser_/.test(message)) return new ReadError('needs-browser', NOT_CONNECTED)
  if (/user said no/i.test(message)) return new ReadError('failed', `you turned down Browser's request to open the page (${message})`)
  return new ReadError('failed', `Kothar's Browser couldn't read it: ${message}`)
}
