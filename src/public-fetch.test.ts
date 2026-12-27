import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { ask, createPublicFetch, isPublicSite, type Address } from './public-fetch.ts'
import { fetchPage } from './web.ts'

const PUBLIC = '93.184.215.14'
const servers: Server[] = []
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    server.close()
  }
})

async function serve(handler: RequestListener): Promise<number> {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

// A made-up internet: names and their addresses, with one local server answering for every public address. Everything
// asked for is recorded, with the address it would have connected to.
async function internet(names: Record<string, string[]>, handler: RequestListener) {
  const port = await serve(handler)
  const asked: { url: string; addresses: string[]; headers: Record<string, string> }[] = []
  const looked: string[] = []
  const fetch = createPublicFetch({
    resolve: async (name) => {
      looked.push(name)
      const found = names[name]
      if (!found) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: 'ENOTFOUND' })
      return found.map((address): Address => ({ address, family: address.includes(':') ? 6 : 4 }))
    },
    ask: (hop) => {
      asked.push({ url: hop.url.href, addresses: hop.addresses.map((a) => a.address), headers: hop.headers })
      const local = new URL(hop.url)
      local.protocol = 'http:'
      local.port = String(port)
      return ask({ ...hop, url: local, addresses: [{ address: '127.0.0.1', family: 4 }], headers: { ...hop.headers, host: hop.url.host } })
    },
  })
  return { fetch, asked, looked }
}
const redirects = (to: Record<string, string>, page = 'the page'): RequestListener => (request, response) => {
  const location = to[`${request.headers.host}${request.url}`]
  if (location) response.writeHead(302, { location }).end()
  else response.writeHead(200, { 'content-type': 'text/html' }).end(page)
}

describe('ordinary public pages', () => {
  it('follows http to https, www and short links, and says where it ended up', async () => {
    const web = await internet(
      { 'sho.rt': [PUBLIC], 'example.com': [PUBLIC], 'www.example.com': [PUBLIC] },
      redirects({ 'sho.rt/a': 'http://example.com/story', 'example.com/story': 'https://www.example.com/story', 'www.example.com/story': '/2026/story?x=1#top' }),
    )
    const page = await fetchPage(web.fetch, 'https://sho.rt/a')
    expect(page).toMatchObject({ status: 200, body: 'the page', finalUrl: 'https://www.example.com/2026/story?x=1' })
    expect(web.asked.map((hop) => hop.url)).toEqual(['https://sho.rt/a', 'http://example.com/story', 'https://www.example.com/story', 'https://www.example.com/2026/story?x=1#top'])
  })

  it.each([
    ['gzip', gzipSync],
    ['br', brotliCompressSync],
  ])('unpacks a page sent as %s', async (encoding, pack) => {
    const web = await internet({ 'example.com': [PUBLIC] }, (_request, response) => response.writeHead(200, { 'content-encoding': encoding }).end(pack('héllo '.repeat(5000))))
    expect((await fetchPage(web.fetch, 'https://example.com/')).body).toBe('héllo '.repeat(5000))
  })

  it('an answer with no body is an empty page', async () => {
    const web = await internet({ 'example.com': [PUBLIC] }, (_request, response) => response.writeHead(204).end())
    expect(await fetchPage(web.fetch, 'https://example.com/')).toMatchObject({ status: 204, body: '' })
  })

  it("a name that doesn't exist is still said plainly", async () => {
    const web = await internet({}, redirects({}))
    await expect(fetchPage(web.fetch, 'https://nowhere.example/')).rejects.toMatchObject({ kind: 'not-found', message: expect.stringContaining("nowhere.example doesn't exist") })
  })

  it('stops on time while a name is still being looked up, or a site never answers', async () => {
    const reason = new DOMException('too slow', 'TimeoutError')
    const stop = new AbortController()
    const stuck = createPublicFetch({ resolve: () => new Promise(() => {}) })('https://example.com/', { signal: stop.signal })
    stop.abort(reason)
    await expect(stuck).rejects.toBe(reason)

    const stop2 = new AbortController()
    const web = await internet({ 'example.com': [PUBLIC] }, () => stop2.abort(reason))
    await expect(web.fetch('https://example.com/', { signal: stop2.signal })).rejects.toBe(reason)
  })

  it('gives up on a link that redirects in circles', async () => {
    const web = await internet({ 'example.com': [PUBLIC] }, redirects({ 'example.com/a': '/b', 'example.com/b': '/a' }))
    await expect(fetchPage(web.fetch, 'https://example.com/a')).rejects.toThrow(/redirects more than 20 times/)
    expect(web.asked).toHaveLength(21)
  })
})

describe("the user's own computer and network", () => {
  it.each(['http://127.0.0.1:4317/', 'http://[::ffff:127.0.0.1]:4317/', 'http://192.168.1.1/', 'http://2130706433/', 'http://localhost/', 'http://printer.local/', 'http://[fd00::1]/'])('a public link that redirects to %s is refused before it is asked for', async (to) => {
    const web = await internet({ 'example.com': [PUBLIC], localhost: ['127.0.0.1'], 'printer.local': ['192.168.1.9'] }, redirects({ 'example.com/a': to }))
    await expect(fetchPage(web.fetch, 'https://example.com/a')).rejects.toMatchObject({ kind: 'unsupported', message: expect.stringMatching(/^the link redirects to .*, which isn't a public address/) })
    expect(web.asked).toHaveLength(1)
  })

  it('checks every stop, not only the first redirect', async () => {
    const web = await internet({ 'example.com': [PUBLIC], 'b.example': [PUBLIC] }, redirects({ 'example.com/a': 'https://b.example/', 'b.example/': 'http://10.0.0.5/admin' }))
    await expect(fetchPage(web.fetch, 'https://example.com/a')).rejects.toThrow(/redirects to 10\.0\.0\.5, which isn't a public address/)
    expect(web.asked).toHaveLength(2)
  })

  it('a public name that leads to a private address is refused', async () => {
    const web = await internet({ 'sneaky.example': ['127.0.0.1', '::1', '::ffff:10.0.0.1'] }, redirects({}))
    await expect(fetchPage(web.fetch, 'https://sneaky.example/')).rejects.toThrow(/^sneaky\.example isn't a public address/)
    expect(web.asked).toEqual([])
  })

  it('looks a name up once and connects only to the public addresses that were checked', async () => {
    const web = await internet({ 'mixed.example': ['192.168.1.1', PUBLIC] }, redirects({}))
    await fetchPage(web.fetch, 'https://mixed.example/')
    expect(web.looked).toEqual(['mixed.example'])
    expect(web.asked[0]!.addresses).toEqual([PUBLIC])
  })

  it.each(['file:///etc/passwd', 'ftp://example.com/x', 'data:text/html,hi'])('a redirect to %s is refused', async (to) => {
    const web = await internet({ 'example.com': [PUBLIC] }, redirects({ 'example.com/a': to }))
    await expect(fetchPage(web.fetch, 'https://example.com/a')).rejects.toMatchObject({ kind: 'unsupported' })
  })

  it('cookies and authorization stay with the site they were for', async () => {
    const web = await internet({ 'example.com': [PUBLIC], 'other.example': [PUBLIC] }, redirects({ 'example.com/a': '/b', 'example.com/b': 'https://other.example/' }))
    await web.fetch('https://example.com/a', { headers: { Cookie: 'a=1', Authorization: 'Bearer made-up', 'User-Agent': 'x' } })
    expect(web.asked.map(({ headers }) => [headers.cookie, headers.authorization, headers['user-agent']])).toEqual([
      ['a=1', 'Bearer made-up', 'x'],
      ['a=1', 'Bearer made-up', 'x'],
      [undefined, undefined, 'x'],
    ])
  })

  it("a page Chrome loaded is checked by name and by address, and a name this computer can't look up passes", async () => {
    const at = (address: string) => async (): Promise<Address[]> => [{ address, family: 4 }]
    expect(await isPublicSite(new URL('http://192.168.1.1/'), at(PUBLIC))).toBe(false)
    expect(await isPublicSite(new URL('https://intranet.example/'), at('10.0.0.8'))).toBe(false)
    expect(await isPublicSite(new URL('https://example.com/'), at(PUBLIC))).toBe(true)
    expect(await isPublicSite(new URL('https://proxied.example/'), () => Promise.reject(new Error('ENOTFOUND')))).toBe(true)
  })
})

it('connects to the address it was given, under the name in the link', async () => {
  const requests: IncomingMessage[] = []
  const port = await serve((request, response) => {
    requests.push(request)
    response.end('here')
  })
  const response = await ask({ url: new URL(`http://no-such-name.invalid:${port}/x`), addresses: [{ address: '127.0.0.1', family: 4 }], headers: {} })
  expect(await response.text()).toBe('here')
  expect(requests[0]!.headers.host).toBe(`no-such-name.invalid:${port}`)
})
