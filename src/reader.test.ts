import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ExtensionRun } from '@kothar/extension-api'
import { ReadError } from './honest.ts'
import { createLinkReader, toolResult, TOOL } from './index.ts'
import { bestThumbnail, embedPictures, readLink, sizeOf, ytdlpArgs, type Deps } from './reader.ts'
import { pathsOf } from './tools.ts'

const cleanups: string[] = []
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])

type Route = { status?: number; type?: string; body: string | Buffer; url?: string }
function fakeFetch(routes: Record<string, Route>, seen: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input)
    seen.push(url)
    const key = Object.keys(routes).find((prefix) => url.startsWith(prefix))
    if (!key) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    const route = routes[key]!
    const response = new Response(typeof route.body === 'string' ? route.body : new Uint8Array(route.body), { status: route.status ?? 200, headers: { 'content-type': route.type ?? 'text/html; charset=utf-8' } })
    Object.defineProperty(response, 'url', { value: route.url ?? url })
    return response
  }) as typeof fetch
}

type Call = { command: string; args: string[] }
function fakeRun(handler: (command: string, args: string[]) => { code?: number | null; stdout?: string; stderr?: string } | void, calls: Call[] = []): ExtensionRun {
  return async (command, args) => {
    calls.push({ command, args })
    const result = handler(command, args) ?? {}
    return { code: result.code === undefined ? 0 : result.code, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  }
}

function setup(options: { ytdlp?: boolean; whisper?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'link-reader-'))
  cleanups.push(root)
  const paths = pathsOf(join(root, 'ext'))
  if (options.ytdlp !== false) {
    mkdirSync(paths.bin, { recursive: true })
    writeFileSync(paths.ytdlp, '')
  }
  if (options.whisper) {
    mkdirSync(join(paths.venv, 'bin'), { recursive: true })
    writeFileSync(paths.python, '')
    mkdirSync(paths.model, { recursive: true })
    writeFileSync(join(paths.model, 'model.bin'), '')
    writeFileSync(paths.script, '')
  }
  return { paths, dir: join(root, 'space', 'link-reader') }
}

const deps = (base: ReturnType<typeof setup>, run: ExtensionRun, fetchImpl: typeof fetch, transcribeOn = true): Deps => ({ run, fetch: fetchImpl, paths: base.paths, dir: base.dir, transcribeOn })
const ON = { transcribe: true, pictures: true }

const YOUTUBE_INFO = {
  id: 'jNQXAC9IVRw',
  title: 'Me at the zoo',
  description: 'The first video on YouTube.',
  uploader: 'jawed',
  channel: 'jawed',
  timestamp: 1114313512,
  view_count: 451553244,
  like_count: 20190804,
  comment_count: 10000000,
  duration: 19,
  formats: [{ format_id: '18', vcodec: 'avc1', acodec: 'mp4a' }],
  subtitles: { de: [{ ext: 'json3', url: 'https://www.youtube.com/api/timedtext?lang=de' }], en: [{ ext: 'json3', url: 'https://www.youtube.com/api/timedtext?lang=en' }] },
  automatic_captions: { 'zh-Hans': [{ ext: 'json3', url: 'https://www.youtube.com/api/timedtext?lang=zh' }] },
}

const REEL_INFO = {
  id: 'Dg_YEJhhDl-',
  title: 'Video by level5esper',
  description: 'Is playing video games more important than a CS degree?',
  uploader: 'level5esper',
  channel: 'level5esper',
  uploader_id: '43542316961',
  timestamp: 1797383005,
  like_count: 1443,
  comment_count: 16,
  formats: [
    { format_id: 'dash-a', vcodec: 'none', acodec: 'mp4a.40.5' },
    { format_id: 'dash-v', vcodec: 'vp09', acodec: 'none' },
  ],
}

const thumbs = (n: string) => [
  { url: `https://scontent.cdninstagram.com/${n}.jpg?stp=c0.135.1080.1080a_dst-jpg_e35_s150x150_tt6` },
  { url: `https://scontent.cdninstagram.com/${n}.jpg?stp=dst-jpg_e35_p640x640_sh2.08_tt6` },
  { url: `https://scontent.cdninstagram.com/${n}.jpg?stp=dst-jpg_e35_tt6&full=1` },
]
const CAROUSEL_INFO = {
  _type: 'playlist',
  id: 'DgYNfWAIOp2',
  title: 'Post by asia.usf',
  description: 'Introducing our Personal Relations Chair for 2026-2027, April Gao',
  uploader: 'Asian Students in America',
  channel: 'asia.usf',
  timestamp: 1796068737,
  like_count: 701,
  comment_count: 11,
  entries: [
    { id: 'a', title: 'Video by asia.usf', formats: [], thumbnails: thumbs('one') },
    { id: 'b', title: 'Video by asia.usf', formats: [], thumbnails: thumbs('two') },
  ],
}

describe('YouTube', () => {
  it('reads details and English captions, asking for one track only', async () => {
    const base = setup()
    const seen: string[] = []
    const calls: Call[] = []
    const run = fakeRun((_c, args) => (args.includes('-J') ? { stdout: JSON.stringify(YOUTUBE_INFO) } : { code: 1 }), calls)
    const fetchImpl = fakeFetch({ 'https://www.youtube.com/api/timedtext?lang=en': { type: 'application/json', body: JSON.stringify({ events: [{ segs: [{ utf8: 'All right, so here we are' }] }] }) } }, seen)
    const post = await readLink('https://youtu.be/jNQXAC9IVRw', ON, deps(base, run, fetchImpl))
    expect(post).toMatchObject({ site: 'youtube', kind: 'video', title: 'Me at the zoo', author: 'jawed', counts: { likes: 20190804 }, transcript: { source: 'captions', language: 'en', text: 'All right, so here we are' } })
    expect(seen).toEqual(['https://www.youtube.com/api/timedtext?lang=en'])
    // No config, cookies or browser logins, and its cache kept in Link Reader's folder.
    expect(calls[0]!.args).toEqual(expect.arrayContaining(['--ignore-config', '--no-cookies', '--no-cookies-from-browser', '--no-playlist', '--cache-dir', base.paths.cache]))
  })

  it("a rate-limited caption request is a note, and the video's details are still returned", async () => {
    const base = setup()
    const run = fakeRun((_c, args) => (args.includes('-J') ? { stdout: JSON.stringify({ ...YOUTUBE_INFO, formats: [] }) } : { code: 1 }))
    const fetchImpl = fakeFetch({ 'https://www.youtube.com/api/timedtext': { status: 429, body: 'Too Many Requests' } })
    const post = await readLink('https://www.youtube.com/watch?v=jNQXAC9IVRw', ON, deps(base, run, fetchImpl))
    expect(post.transcript).toBeUndefined()
    expect(post.notes.join(' ')).toMatch(/rate-limited the captions/)
  })

  it("YouTube's bot check is a failure, not a result", async () => {
    const base = setup()
    const run = fakeRun(() => ({ code: 1, stderr: "ERROR: [youtube] jNQXAC9IVRw: Sign in to confirm you're not a bot. Use --cookies-from-browser" }))
    await expect(readLink('https://youtu.be/jNQXAC9IVRw', ON, deps(base, run, fakeFetch({})))).rejects.toMatchObject({ kind: 'blocked' })
    expect(existsSync(join(base.dir, 'youtube-jNQXAC9IVRw'))).toBe(false)
  })

  it('without yt-dlp installed, says setup is needed', async () => {
    const base = setup({ ytdlp: false })
    await expect(readLink('https://youtu.be/jNQXAC9IVRw', ON, deps(base, fakeRun(() => {}), fakeFetch({})))).rejects.toMatchObject({ kind: 'setup' })
  })
})

describe('Instagram', () => {
  it('a reel without captions is transcribed by Whisper, and the audio is deleted after', async () => {
    const base = setup({ whisper: true })
    const calls: Call[] = []
    let audioDir = ''
    const run = fakeRun((command, args) => {
      if (args.includes('-J')) return { stdout: JSON.stringify(REEL_INFO) }
      if (args.includes('-f')) {
        const out = args[args.indexOf('-o') + 1]!
        audioDir = join(out, '..')
        writeFileSync(out.replace('%(ext)s', 'm4a'), 'audio')
        return {}
      }
      if (command === base.paths.python) {
        expect(existsSync(join(audioDir, 'audio.m4a'))).toBe(true)
        return { stdout: JSON.stringify({ language: 'en', duration: 78, text: 'Is playing video games more important than a CS degree?' }) }
      }
      return { code: 1 }
    }, calls)
    const post = await readLink('https://www.instagram.com/reel/Dg_YEJhhDl-/?utm_source=ig_web_copy_link', ON, deps(base, run, fakeFetch({})))
    expect(post).toMatchObject({ kind: 'video', author: 'level5esper', transcript: { source: 'whisper', language: 'en' } })
    expect(post.title).toBeUndefined() // "Video by level5esper" isn't a title
    expect(post.handle).toBeUndefined()
    expect(audioDir).not.toBe('')
    expect(existsSync(audioDir)).toBe(false)
    const whisper = calls.find((c) => c.command === base.paths.python)!
    expect(whisper.args[0]).toBe(base.paths.script)
  })

  it('Whisper runs with Hugging Face switched off, so transcribing reaches nothing', async () => {
    const base = setup({ whisper: true })
    const envs: (Record<string, string> | undefined)[] = []
    const run: ExtensionRun = async (command, args, options) => {
      if (args.includes('-J')) return { code: 0, stdout: JSON.stringify(REEL_INFO), stderr: '' }
      if (args.includes('-f')) {
        writeFileSync(args[args.indexOf('-o') + 1]!.replace('%(ext)s', 'm4a'), 'audio')
        return { code: 0, stdout: '', stderr: '' }
      }
      envs.push(options?.env)
      return { code: 0, stdout: '{"language":"en","text":"hi"}', stderr: '' }
    }
    await readLink('https://www.instagram.com/reel/Dg_YEJhhDl-/', ON, deps(base, run, fakeFetch({})))
    expect(envs[0]).toMatchObject({ HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', ORT_DISABLE_TELEMETRY: '1' })
  })

  it('with transcription off, the reel is read and the missing transcript explained', async () => {
    const base = setup()
    const run = fakeRun((_c, args) => (args.includes('-J') ? { stdout: JSON.stringify(REEL_INFO) } : { code: 1 }))
    const post = await readLink('https://www.instagram.com/reel/Dg_YEJhhDl-/', ON, deps(base, run, fakeFetch({}), false))
    expect(post.transcript).toBeUndefined()
    expect(post.notes.join(' ')).toMatch(/Transcription is off/)
  })

  it("a carousel's full-size pictures are saved in the space's folder", async () => {
    const base = setup()
    const seen: string[] = []
    const run = fakeRun((_c, args) => (args.includes('-J') ? { stdout: JSON.stringify(CAROUSEL_INFO) } : { code: 1 }))
    const fetchImpl = fakeFetch({ 'https://scontent.cdninstagram.com/': { type: 'image/jpeg', body: JPEG } }, seen)
    const post = await readLink('https://www.instagram.com/p/DgYNfWAIOp2/', ON, deps(base, run, fetchImpl))
    expect(post).toMatchObject({ kind: 'pictures', items: 2, author: 'Asian Students in America', handle: 'asia.usf', counts: { likes: 701, comments: 11 } })
    expect(post.pictures).toEqual([join(base.dir, 'instagram-DgYNfWAIOp2', 'picture-1.jpg'), join(base.dir, 'instagram-DgYNfWAIOp2', 'picture-2.jpg')])
    expect(readFileSync(post.pictures[0]!)).toEqual(JPEG)
    expect(seen.every((u) => u.includes('full=1'))).toBe(true)

    const result = toolResult(post, join(base.dir, post.id))
    expect(result.content.filter((c) => c.type === 'image')).toHaveLength(2)
    const text = String(result.content[0]!.text)
    expect(text).toMatch(/Instagram carousel of 2 items/)
    expect(text).toMatch(/Posted by: Asian Students in America \(@asia\.usf\)/)
    expect(text).toMatch(/Counts: 701 likes, 11 comments/)
    expect(existsSync(join(base.dir, post.id, 'read.md'))).toBe(true)
  })

  it("falls back to the embed page's pictures when yt-dlp lists none", async () => {
    const base = setup()
    const info = { ...CAROUSEL_INFO, entries: CAROUSEL_INFO.entries.map((e) => ({ ...e, thumbnails: [] })) }
    const run = fakeRun((_c, args) => (args.includes('-J') ? { stdout: JSON.stringify(info) } : { code: 1 }))
    const embed = '<script>{\\"display_url\\":\\"https:\\/\\/scontent.cdninstagram.com\\/x.jpg?a=1\\u0026b=2\\"}</script>'
    const fetchImpl = fakeFetch({ 'https://www.instagram.com/p/DgYNfWAIOp2/embed': { body: embed }, 'https://scontent.cdninstagram.com/': { type: 'image/jpeg', body: JPEG } })
    const post = await readLink('https://www.instagram.com/p/DgYNfWAIOp2/', ON, deps(base, run, fetchImpl))
    expect(post.pictures).toHaveLength(1)
  })

  it('a login-only post is a sign-in failure, and nothing is kept', async () => {
    const base = setup()
    const run = fakeRun(() => ({ code: 1, stderr: 'ERROR: [Instagram] Cxyz: Requested content is not available, rate-limit reached or login required. Use --cookies, --cookies-from-browser' }))
    const error = await readLink('https://www.instagram.com/p/Cxyz/', ON, deps(base, run, fakeFetch({}))).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ReadError)
    expect((error as ReadError).kind).toBe('login')
    expect(existsSync(join(base.dir, 'instagram-Cxyz'))).toBe(false)
  })

  it('picks the full-size picture and reads embed pages', () => {
    expect(bestThumbnail({ thumbnails: thumbs('one') })).toMatch(/full=1$/)
    expect(bestThumbnail({ thumbnails: [{ url: 'a', width: 100 }, { url: 'b', width: 1080 }, { url: 'c', width: 640 }] })).toBe('b')
    expect(embedPictures('<img class="EmbeddedMediaImage" alt="x" src="https://scontent.cdninstagram.com/y.jpg?a=1&amp;b=2">')).toEqual(['https://scontent.cdninstagram.com/y.jpg?a=1&b=2'])
  })
})

describe('TikTok', () => {
  it("tells the poster's name from their handle, and drops a title that's just the caption cut short", async () => {
    const base = setup()
    const info = {
      id: '6718335390845095173',
      title: 'Scramble up ur name & I’ll try to guess it😍❤️ #foryoupage #petsoftikt...',
      description: 'Scramble up ur name & I’ll try to guess it😍❤️ #foryoupage #petsoftiktok #aesthetic',
      uploader: 'scout2015',
      channel: 'Scout, Suki & Stella',
      uploader_id: '6659752019493208069',
      timestamp: 1564234358,
      view_count: 161300,
      like_count: 35300,
      comment_count: 5473,
      repost_count: 2212,
      duration: 10,
      formats: [{ format_id: 'h264', vcodec: 'h264', acodec: 'aac' }],
      subtitles: { 'eng-US': [{ ext: 'vtt', url: 'https://www.tiktok.com/sub.vtt' }] },
    }
    const run = fakeRun((_c, args) => (args.includes('-J') ? { stdout: JSON.stringify(info) } : { code: 1 }))
    const post = await readLink('https://www.tiktok.com/@scout2015/video/6718335390845095173', ON, deps(base, run, fakeFetch({ 'https://www.tiktok.com/sub.vtt': { type: 'text/vtt', body: 'WEBVTT\n\n00:00.000 --> 00:01.000\nhi Scout' } })))
    expect(post).toMatchObject({ author: 'Scout, Suki & Stella', handle: 'scout2015', counts: { shares: 2212 }, transcript: { source: 'captions', text: 'hi Scout' } })
    expect(post.title).toBeUndefined()
  })
})

describe('web pages', () => {
  const article = readFileSync(new URL('./fixtures/article.html', import.meta.url), 'utf8')

  it('reads the article text and details, with no setup needed', async () => {
    const base = setup({ ytdlp: false })
    const seen: string[] = []
    const post = await readLink('https://news.example.com/tide', ON, deps(base, fakeRun(() => ({ code: 1 })), fakeFetch({ 'https://news.example.com/': { body: article } }, seen)))
    expect(post).toMatchObject({ kind: 'page', title: 'Tide gauge goes live', author: 'Ada Reyes', date: '2026-11-02T09:30:00Z' })
    expect(post.text).toMatch(/## How it works/)
    expect(post.text).toMatch(/- A radar sensor/)
    expect(post.text).not.toMatch(/Home\s*News\s*Log in/)
    expect(seen).toEqual(['https://news.example.com/tide'])
  })

  it("a Reddit block page is a failure with the reason, never 'ok'", async () => {
    const base = setup()
    const blocked = readFileSync(new URL('./fixtures/reddit-blocked.html', import.meta.url), 'utf8')
    const fetchImpl = fakeFetch({ 'https://www.reddit.com/': { status: 403, body: blocked } })
    await expect(readLink('https://www.reddit.com/r/rust/comments/1abcd2/title/', ON, deps(base, fakeRun(() => {}), fetchImpl))).rejects.toMatchObject({
      kind: 'blocked',
      message: expect.stringMatching(/blocked by network security/),
    })
  })

  it('a JavaScript-only page needs a real browser', async () => {
    const base = setup()
    const shell = readFileSync(new URL('./fixtures/spa-shell.html', import.meta.url), 'utf8')
    await expect(readLink('https://app.example.com/', ON, deps(base, fakeRun(() => {}), fakeFetch({ 'https://app.example.com/': { body: shell } })))).rejects.toMatchObject({ kind: 'browser' })
  })

  it('a redirect to a sign-in page is a sign-in failure', async () => {
    const base = setup()
    const fetchImpl = fakeFetch({ 'https://www.linkedin.com/': { body: '<html><title>Sign Up | LinkedIn</title><body>Join now</body></html>', url: 'https://www.linkedin.com/authwall?trk=1' } })
    await expect(readLink('https://www.linkedin.com/posts/someone_x', ON, deps(base, fakeRun(() => {}), fetchImpl))).rejects.toMatchObject({ kind: 'login' })
  })

  it('an offline computer or a missing host is a clear failure', async () => {
    const base = setup()
    await expect(readLink('https://nowhere.example/', ON, deps(base, fakeRun(() => {}), fakeFetch({})))).rejects.toMatchObject({ kind: 'not-found' })
  })
})

describe('Reddit and X', () => {
  it("reads a Reddit post and its top comments from Reddit's public JSON", async () => {
    const base = setup()
    const listing = [
      { data: { children: [{ kind: 't3', data: { title: 'Why is my build slow?', selftext: 'It takes ten minutes.', author: 'ferris', subreddit_name_prefixed: 'r/rust', created_utc: 1796000000, score: 42, num_comments: 3 } }] } },
      { data: { children: [{ kind: 't1', data: { author: 'crab', body: 'Try sccache.', score: 10 } }] } },
    ]
    const seen: string[] = []
    const fetchImpl = fakeFetch({ 'https://www.reddit.com/': { type: 'application/json', body: JSON.stringify(listing) } }, seen)
    const post = await readLink('https://old.reddit.com/r/rust/comments/1abcd2/why/', ON, deps(base, fakeRun(() => {}), fetchImpl))
    expect(seen[0]).toBe('https://www.reddit.com/r/rust/comments/1abcd2/why.json?raw_json=1&limit=20')
    expect(post).toMatchObject({ title: 'Why is my build slow?', author: 'u/ferris', handle: 'r/rust', counts: { score: 42, comments: 3 }, comments: [{ author: 'crab', text: 'Try sccache.' }] })
  })

  it("reads an X post's text from X's oEmbed when yt-dlp finds no video", async () => {
    const base = setup()
    const run = fakeRun(() => ({ code: 1, stderr: 'ERROR: [twitter] 20: No video could be found in this tweet' }))
    const html = '<blockquote class="twitter-tweet"><p lang="en" dir="ltr">just setting up my twttr</p>&mdash; jack (@jack) <a href="https://twitter.com/jack/status/20">March 21, 2006</a></blockquote>'
    const fetchImpl = fakeFetch({ 'https://publish.twitter.com/oembed': { type: 'application/json', body: JSON.stringify({ html, author_name: 'jack', author_url: 'https://twitter.com/jack' }) } })
    const post = await readLink('https://x.com/jack/status/20', ON, deps(base, run, fetchImpl))
    expect(post).toMatchObject({ site: 'x', text: 'just setting up my twttr', author: 'jack', handle: 'jack', date: '2006-03-21' })
  })

  it('an X profile is a sign-in failure', async () => {
    const base = setup()
    await expect(readLink('https://x.com/jack', ON, deps(base, fakeRun(() => {}), fakeFetch({})))).rejects.toMatchObject({ kind: 'login' })
  })
})

describe('the tool', () => {
  it('returns a failure as an MCP error, not as content', async () => {
    const extension = createLinkReader({ fetch: fakeFetch({ 'https://www.reddit.com/': { status: 403, body: readFileSync(new URL('./fixtures/reddit-blocked.html', import.meta.url), 'utf8') } }) })
    const tool = extension.tools!.find((t) => t.name === TOOL)!
    const root = mkdtempSync(join(tmpdir(), 'link-reader-tool-'))
    cleanups.push(root)
    const host = {
      storage: { dir: join(root, 'ext') },
      space: () => ({ id: 'space1' }),
      chatStorage: (id: string) => ({ dir: join(root, 'chats', id) }),
      run: async () => ({ code: 1, stdout: '', stderr: '' }),
    }
    const result = (await tool.run({ url: 'https://www.reddit.com/r/rust/comments/1abcd2/x/' }, { caller: { id: 'w1', name: 'w', engine: 'fake', worker: true }, values: { transcribe: true }, host: host as never })) as {
      isError?: boolean
      content: { type: string; text?: string }[]
    }
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(/^Couldn't read/)
    expect(result.content[0]!.text).toMatch(/blocked/)
  })

  it("keeps a subagent's reads in its space's folder", async () => {
    const article = readFileSync(new URL('./fixtures/article.html', import.meta.url), 'utf8')
    const extension = createLinkReader({ fetch: fakeFetch({ 'https://news.example.com/': { body: article } }) })
    const root = mkdtempSync(join(tmpdir(), 'link-reader-tool-'))
    cleanups.push(root)
    const host = { storage: { dir: join(root, 'ext') }, space: () => ({ id: 'space1' }), chatStorage: (id: string) => ({ dir: join(root, 'chats', id) }), run: async () => ({ code: 1, stdout: '', stderr: '' }) }
    const result = (await extension.tools![0]!.run({ url: 'https://news.example.com/tide' }, { caller: { id: 'w1', name: 'w', engine: 'fake', worker: true }, values: {}, host: host as never })) as { isError?: boolean }
    expect(result.isError).toBeUndefined()
    const folder = readdirSync(join(root, 'chats', 'space1', 'link-reader'))
    expect(folder).toHaveLength(1)
    expect(readdirSync(join(root, 'chats', 'space1', 'link-reader', folder[0]!)).sort()).toEqual(['read.json', 'read.md'])
  })
})

it('passes a local Node to yt-dlp only when there is one', () => {
  const paths = pathsOf('/x')
  expect(ytdlpArgs({ paths }, 'instagram', ['u'])).not.toContain('--js-runtimes')
  expect(ytdlpArgs({ paths, node: '/usr/bin/node' }, 'youtube', ['u'])).toEqual(expect.arrayContaining(['--js-runtimes', 'node:/usr/bin/node', '--no-playlist']))
})

it("counts the programs' disk use once, not again through a venv's links", () => {
  const root = mkdtempSync(join(tmpdir(), 'link-reader-size-'))
  cleanups.push(root)
  mkdirSync(join(root, 'lib'))
  writeFileSync(join(root, 'lib', 'a'), 'x'.repeat(1000))
  symlinkSync(join(root, 'lib'), join(root, 'lib64'))
  expect(sizeOf(root)).toBe(1000)
})
