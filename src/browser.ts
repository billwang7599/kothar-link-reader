// Reading a page in the user's own Chrome, through Kothar's Browser, when a plain read can't: the page needs a sign-in,
// blocks automated readers, or needs JavaScript. Only Browser's public tools, called through host.callTool as the chat's
// agent would call them (Kothar lists each call in the chat's Activity, and Browser asks first if its settings say so):
// - browser_tabs list, to know which tabs were there before;
// - browser_open with newTab, a tab of its own in the background (Browser never brings Chrome forward);
// - browser_eval, which runs extractPage (extract.ts) in the page and hands back its result in parts, since one
//   browser_eval result is cut at 8,000 characters;
// - browser_tabs close for each tab the read opened, and browser_tabs switch to give the chat back the tab it had.
// Link Reader never sees a password or a cookie: it reads what the page shows the user.
import { extractPage, type ExtractOptions, type Extracted } from './extract.ts'
import { ReadError } from './honest.ts'

// One call to one of Browser's tools for the chat that asked for the read.
export type CallTool = (name: string, input: Record<string, unknown>) => Promise<unknown>

export type BrowserRoute = {
  on: boolean // the setting: Use Browser for pages that need sign-in
  connected: () => boolean // Browser is on in Kothar (host.extensionEnabled('browser'))
  call: CallTool
}

export const BROWSER_SETTINGS_PATH = 'Settings → Browser'
// Each part of the page's result stays under browser_eval's 8,000-character cut, JSON quoting included.
export const PART_CHARS = 7_000
// The most a page's result may be, in characters of JSON: about 60 browser_eval calls at most.
export const MAX_RESULT_CHARS = 400_000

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

// The script browser_eval runs: extractPage on the page, its JSON kept in the page, and the first part handed back.
// Later calls hand back the next part (partScript); the last one clears what was kept.
const KEPT = '__kotharLinkReader'
const PART = `function (start) {
  const r = globalThis.${KEPT}
  if (typeof r !== 'string') return { gone: true }
  let end = Math.min(r.length, start + ${PART_CHARS})
  while (end > start + 64 && JSON.stringify({ total: r.length, end, part: r.slice(start, end) }).length > ${PART_CHARS + 500}) end = start + Math.floor((end - start) * 0.7)
  if (end >= r.length) delete globalThis.${KEPT}
  return { total: r.length, end, part: r.slice(start, end) }
}`
export function firstScript(options: ExtractOptions): string {
  return [
    `const r = JSON.stringify((${extractPage.toString()})(document, location.href, ${JSON.stringify(options)}))`,
    `if (r.length > ${MAX_RESULT_CHARS}) return { tooBig: r.length }`,
    `globalThis.${KEPT} = r`,
    `return (${PART})(0)`,
  ].join('\n')
}
export const partScript = (start: number) => `(${PART})(${start})`

type Part = { total?: number; end?: number; part?: string; gone?: boolean; tooBig?: number }
const parsePart = (result: unknown): Part => {
  const first = textOf(result).split('\n')[0] ?? ''
  try {
    return JSON.parse(first) as Part
  } catch {
    throw new ReadError('failed', `Browser's answer wasn't readable (${first.slice(0, 200)})`)
  }
}

async function pull(call: CallTool, options: ExtractOptions): Promise<Extracted> {
  let got = parsePart(await call('browser_eval', { script: firstScript(options) }))
  if (got.tooBig) throw new ReadError('unsupported', `the page is too big to read through Browser (${Math.round(got.tooBig / 1000)} thousand characters of details)`)
  let json = ''
  for (let calls = 0; ; calls++) {
    if (got.gone || typeof got.part !== 'string' || typeof got.end !== 'number' || typeof got.total !== 'number') throw new ReadError('failed', 'the page changed while it was being read')
    json += got.part
    if (got.end >= got.total) break
    if (calls > MAX_RESULT_CHARS / 1000) throw new ReadError('failed', 'Browser handed back the page in too many parts')
    got = parsePart(await call('browser_eval', { script: partScript(got.end) }))
  }
  return JSON.parse(json) as Extracted
}

export const NOT_CONNECTED = `Link Reader can read pages like this in your own Chrome, where you're signed in, but Kothar's Browser isn't connected: connect it in ${BROWSER_SETTINGS_PATH}`

// Reads url in a background tab of the user's Chrome and closes it after, whatever happened.
export async function readInBrowser(route: BrowserRoute, url: string, options: ExtractOptions): Promise<Extracted> {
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
    return await pull(route.call, options)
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
