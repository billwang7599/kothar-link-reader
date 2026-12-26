// Every request Link Reader makes for a link goes through here. It's fetch, with one difference: it only ever connects to
// public addresses. Redirects are followed here rather than by fetch, so each stop is checked before it's asked for
// anything: its scheme, its host, and the addresses its name resolves to. The connection is made to those checked
// addresses, so a name can't resolve to something else in between.
import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import { pipeline, Readable } from 'node:stream'
import { constants, createBrotliDecompress, createGunzip } from 'node:zlib'
import { isPrivateHost, isPublicAddress } from './address.ts'
import { ReadError } from './honest.ts'

export type FetchInit = { headers?: Record<string, string>; signal?: AbortSignal }
export type Fetch = (url: string, init?: FetchInit) => Promise<Response>

export type Address = { address: string; family: number }
type Hop = { url: URL; addresses: Address[]; headers: Record<string, string>; signal?: AbortSignal }

export const MAX_REDIRECTS = 20
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const NO_BODY = new Set([101, 103, 204, 205, 304])
// Meant for the site they were given for, never the one it redirects to.
const PERSONAL_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization'])
// What Node's own fetch sends, since some sites answer differently without it.
const FETCH_HEADERS = { connection: 'keep-alive', accept: '*/*', 'accept-language': '*', 'sec-fetch-mode': 'cors', 'accept-encoding': 'br, gzip' }

const lowerCased = (headers: Record<string, string> = {}) => Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]))
const withoutPersonal = (headers: Record<string, string>) => Object.fromEntries(Object.entries(headers).filter(([name]) => !PERSONAL_HEADERS.has(name)))

// Where a redirect leads, or undefined for an answer that isn't one.
function redirectOf(response: Response, from: URL): URL | undefined {
  const location = REDIRECTS.has(response.status) ? response.headers.get('location') : null
  if (!location) return undefined
  try {
    return new URL(location, from)
  } catch {
    throw new ReadError('failed', 'the site redirected to something that is not a link')
  }
}

function checkUrl(url: URL, where: string) {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ReadError('unsupported', `${where} isn't a web page`)
  if (url.username || url.password) throw new ReadError('unsupported', `${where} has a user name or password in its address`)
}

function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

// Asks one address for one page, connecting only to the addresses given. Redirects come back as they are.
export function ask({ url, addresses, headers, signal }: Hop): Promise<Response> {
  const lookup: LookupFunction = (_name, options, done) => (options.all ? done(null, addresses) : done(null, addresses[0]!.address, addresses[0]!.family))
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { headers, lookup, signal, agent: false }, (message) => {
      try {
        resolve(responseOf(message))
      } catch (error) {
        message.destroy()
        reject(error)
      }
    })
    request.on('error', (error) => reject(signal?.aborted ? signal.reason : error))
    request.end()
  })
}

function responseOf(message: IncomingMessage): Response {
  const status = message.statusCode ?? 0
  const headers = new Headers()
  for (let i = 0; i < message.rawHeaders.length; i += 2) headers.append(message.rawHeaders[i]!, message.rawHeaders[i + 1]!)
  if (NO_BODY.has(status)) {
    message.resume()
    return new Response(null, { status, headers })
  }
  return new Response(Readable.toWeb(unzipped(message)) as ReadableStream<Uint8Array>, { status, headers })
}

// Lenient about a stream cut short at its very end, as browsers and fetch are.
function unzipped(message: IncomingMessage): Readable {
  const encoding = message.headers['content-encoding']?.trim().toLowerCase()
  const unzip =
    encoding === 'gzip' || encoding === 'x-gzip'
      ? createGunzip({ flush: constants.Z_SYNC_FLUSH, finishFlush: constants.Z_SYNC_FLUSH })
      : encoding === 'br'
        ? createBrotliDecompress({ flush: constants.BROTLI_OPERATION_FLUSH, finishFlush: constants.BROTLI_OPERATION_FLUSH })
        : undefined
  // An error on either side reaches whoever reads the body.
  return unzip ? pipeline(message, unzip, () => {}) : message
}

export type Resolve = (name: string) => Promise<Address[]>
const systemLookup: Resolve = (name) => dnsLookup(name, { all: true })

// The public addresses a link's host has: none for a private address, or a name that only leads to them.
async function publicAddresses(url: URL, resolve: Resolve): Promise<Address[]> {
  if (isPrivateHost(url.hostname)) return []
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host)) return [{ address: host, family: isIP(host) }]
  return (await resolve(host)).filter(({ address }) => isPublicAddress(address))
}

// Whether a page the user's Chrome loaded is on the public web. A name this computer can't look up counts as public:
// Chrome may have reached it through a proxy, and a name on the user's own network would have been found.
export const isPublicSite = (url: URL, resolve: Resolve = systemLookup): Promise<boolean> =>
  publicAddresses(url, resolve).then((found) => found.length > 0, () => true)

export type Seams = {
  resolve?: Resolve
  ask?: (hop: Hop) => Promise<Response>
}

// seams: made-up name lookups and local servers, for the tests.
export function createPublicFetch({ resolve = systemLookup, ask: askHop = ask }: Seams = {}): Fetch {
  return async (input, { headers: given, signal } = {}) => {
    let url = new URL(input)
    let headers: Record<string, string> = { ...FETCH_HEADERS, ...lowerCased(given) }
    for (let redirects = 0; ; redirects++) {
      const where = redirects ? `the link redirects to ${url.host || url.protocol}, which` : url.host
      checkUrl(url, where)
      let response: Response
      try {
        const addresses = await abortable(publicAddresses(url, resolve), signal)
        if (!addresses.length) throw new ReadError('unsupported', `${where} isn't a public address. Link Reader reads the public web only`)
        response = await askHop({ url, addresses, headers, signal })
      } catch (error) {
        if (error instanceof ReadError || signal?.aborted) throw error
        throw new TypeError('fetch failed', { cause: error }) // as fetch says it
      }
      const next = redirectOf(response, url)
      if (!next) {
        const at = new URL(url)
        at.hash = ''
        Object.defineProperty(response, 'url', { value: at.href })
        return response
      }
      await response.body?.cancel()
      if (redirects >= MAX_REDIRECTS) throw new ReadError('failed', `the link redirects more than ${MAX_REDIRECTS} times`)
      if (next.origin !== url.origin) headers = withoutPersonal(headers)
      url = next
    }
  }
}

export const publicFetch = createPublicFetch()
