import { describe, expect, it } from 'vitest'
import { captionText, json3Text, pickTrack, vttText } from './captions.ts'
import { parseLink, readIdOf, siteOf } from './sites.ts'

describe('links', () => {
  it.each([
    ['https://www.youtube.com/watch?v=jNQXAC9IVRw', 'youtube', 'youtube-jNQXAC9IVRw'],
    ['https://youtu.be/jNQXAC9IVRw?t=3', 'youtube', 'youtube-jNQXAC9IVRw'],
    ['https://www.youtube.com/shorts/abcDEF123', 'youtube', 'youtube-abcDEF123'],
    ['https://www.instagram.com/reel/Dg_YEJhhDl-/?utm_source=ig_web_copy_link', 'instagram', 'instagram-Dg_YEJhhDl-'],
    ['https://www.instagram.com/p/DgYNfWAIOp2/', 'instagram', 'instagram-DgYNfWAIOp2'],
    ['https://www.tiktok.com/@someone/video/7350000000000000000', 'tiktok', 'tiktok-7350000000000000000'],
    ['https://x.com/jack/status/20', 'x', 'x-20'],
    ['https://twitter.com/jack/status/20', 'x', 'x-20'],
    ['https://www.reddit.com/r/rust/comments/1abcd2/some_title/', 'reddit', 'reddit-1abcd2'],
  ])('%s', (link, site, id) => {
    const url = parseLink(link)
    expect(siteOf(url)).toBe(site)
    expect(readIdOf(url, siteOf(url))).toBe(id)
  })

  it('a web page is kept under its host and a hash of the link', () => {
    const url = parseLink('example.com/a?b=1')
    expect(url.href).toBe('https://example.com/a?b=1')
    expect(readIdOf(url, 'web')).toMatch(/^web-example-com-[0-9a-f]{12}$/)
    expect(readIdOf(url, 'web')).toBe(readIdOf(parseLink('https://example.com/a?b=1'), 'web'))
  })

  it.each(['http://localhost:4317/', 'http://127.0.0.1/', 'http://192.168.1.10/', 'http://10.0.0.1/', 'http://[::1]/', 'file:///etc/passwd', 'https://user:pw@example.com/', 'http://intranet/', 'not a link at all'])(
    'refuses %s',
    (link) => {
      expect(() => parseLink(link)).toThrow()
    },
  )
})

describe('captions', () => {
  const track = (ext: string) => [{ ext, url: `https://example.com/${ext}` }]

  it("asks for the uploader's English first", () => {
    const pick = pickTrack({ de: track('json3'), en: track('vtt') }, { 'zh-Hans': track('json3'), en: track('json3') }, 'en')
    expect(pick).toMatchObject({ language: 'en', auto: false, track: { ext: 'vtt' } })
  })

  it("then the site's own captions in the original language, never a translation first", () => {
    expect(pickTrack({}, { 'es-orig': track('json3'), en: track('json3'), 'zh-Hans': track('json3') }, 'es')).toMatchObject({ language: 'es', auto: true })
    expect(pickTrack({}, { 'en-orig': track('json3'), 'zh-Hans': track('json3') }, null)).toMatchObject({ language: 'en', auto: true })
  })

  it('TikTok-style eng-US counts as English, and live chat never counts', () => {
    expect(pickTrack({ 'eng-US': track('vtt') }, {}, undefined)?.language).toBe('eng-US')
    expect(pickTrack({ live_chat: track('json') }, {}, undefined)).toBeUndefined()
  })

  it('reads json3', () => {
    expect(json3Text(JSON.stringify({ events: [{ segs: [{ utf8: 'All right, so here' }] }, { segs: [{ utf8: ' we are' }, { utf8: ' in front' }] }, {}] }))).toBe('All right, so here we are in front')
  })

  it('reads WebVTT without timings, tags or rolling repeats', () => {
    const vtt = `WEBVTT\nKind: captions\nLanguage: en\n\n00:00:00.000 --> 00:00:02.000\nhello <c>there</c>\n\n00:00:02.000 --> 00:00:04.000\nhello there\nfriend &amp; neighbour\n\n00:00:04.000 --> 00:00:05.000\nfriend &amp; neighbour\n`
    expect(vttText(vtt)).toBe('hello there friend & neighbour')
    expect(captionText('srv1', '<transcript><text start="0">Hi &amp; bye</text></transcript>')).toBe('Hi & bye')
  })
})
