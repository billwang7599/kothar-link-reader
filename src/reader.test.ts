import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExtensionRun } from '@kothar/extension-api'
import { failureText, ReadError } from './honest.ts'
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
    mkdirSync(paths.bin, { recursive: true })
    writeFileSync(paths.whisper, '')
    mkdirSync(join(paths.root, 'whisper'), { recursive: true })
    writeFileSync(paths.model, '')
    writeFileSync(paths.vad, '')
  }
  return { paths, dir: join(root, 'space', 'link-reader') }
}

const deps = (base: ReturnType<typeof setup>, run: ExtensionRun, fetchImpl: typeof fetch, transcribeOn = true, os: NodeJS.Platform = 'darwin'): Deps => ({ run, fetch: fetchImpl, paths: base.paths, dir: base.dir, transcribeOn, os })

// What whisper-cli writes with -oj -of <out>: <out>.json.
const whisperJson = (args: string[], language: string, texts: string[]) =>
  writeFileSync(`${args[args.indexOf('-of') + 1]}.json`, JSON.stringify({ result: { language }, transcription: texts.map((text) => ({ text })) }))
// A reel's audio download (yt-dlp -f … -o …/audio.%(ext)s), as yt-dlp would leave it.
const audioDownload = (args: string[], ext = 'm4a') => {
  const out = args[args.indexOf('-o') + 1]!
  writeFileSync(out.replace('%(ext)s', ext), 'audio')
  return join(out, '..')
}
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

  it("points to Install where Kothar has it, on Link Reader's own page in Settings", async () => {
    expect(failureText('https://youtu.be/x', new ReadError('setup', "yt-dlp isn't installed yet"))).toMatch(/Ask the user to open Settings → Link Reader and press Install\.$/)
    const run = fakeRun((_c, args) => (args.includes('-J') ? { stdout: JSON.stringify(REEL_INFO) } : { code: 1 }))
    const post = await readLink('https://www.instagram.com/reel/Dg_YEJhhDl-/', ON, deps(setup(), run, fakeFetch({})))
    expect(post.notes.join(' ')).toContain("Whisper isn't installed yet (Settings → Link Reader → Install)")
  })
})

describe('Instagram', () => {
  it('a reel without captions is turned into WAV, transcribed by whisper.cpp with speech detection on, and the audio deleted after', async () => {
    const base = setup({ whisper: true })
    const calls: Call[] = []
    let audioDir = ''
    const run = fakeRun((command, args) => {
      if (args.includes('-J')) return { stdout: JSON.stringify(REEL_INFO) }
      if (args.includes('-f') && command === base.paths.ytdlp) {
        audioDir = audioDownload(args)
        return {}
      }
      if (command === 'afconvert') {
        expect(args).toEqual(['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', join(audioDir, 'audio.m4a'), join(audioDir, 'speech.wav')])
        writeFileSync(join(audioDir, 'speech.wav'), 'wav')
        return {}
      }
      if (command === base.paths.whisper) {
        expect(existsSync(join(audioDir, 'speech.wav'))).toBe(true)
        whisperJson(args, 'en', [' Is playing video games', ' more important than a CS degree?'])
        return {}
      }
      return { code: 1 }
    }, calls)
    const post = await readLink('https://www.instagram.com/reel/Dg_YEJhhDl-/?utm_source=ig_web_copy_link', ON, deps(base, run, fakeFetch({})))
    expect(post).toMatchObject({ kind: 'video', author: 'level5esper', transcript: { source: 'whisper', language: 'en', text: 'Is playing video games more important than a CS degree?' } })
    expect(post.title).toBeUndefined() // "Video by level5esper" isn't a title
    expect(post.handle).toBeUndefined()
    expect(audioDir).not.toBe('')
    expect(existsSync(audioDir)).toBe(false)
    const download = calls.find((c) => c.command === base.paths.ytdlp && c.args.includes('-f'))!
    expect(download.args[download.args.indexOf('-f') + 1]).toMatch(/^ba\[ext=m4a\]/) // AAC first: macOS decodes it without ffmpeg
    const whisper = calls.find((c) => c.command === base.paths.whisper)!
    expect(whisper.args).toEqual(expect.arrayContaining(['-m', base.paths.model, '--vad', '-vm', base.paths.vad, '-l', 'auto']))
    expect(whisper.args.slice(whisper.args.indexOf('-vt'), whisper.args.indexOf('-vt') + 2)).toEqual(['-vt', '0.25'])
    expect(calls.some((c) => /python|uv$/.test(c.command))).toBe(false)
  })

  it("falls back to ffmpeg for audio macOS can't open", async () => {
    const base = setup({ whisper: true })
    const calls: Call[] = []
    const run = fakeRun((command, args) => {
      if (args.includes('-J')) return { stdout: JSON.stringify(REEL_INFO) }
      if (args.includes('-f') && command === base.paths.ytdlp) return void audioDownload(args, 'webm')
      if (command === 'afconvert') return { code: 1, stderr: "Couldn't open input file" }
      if (command === 'ffmpeg') {
        if (args[0] === '-version') return {}
        writeFileSync(args.at(-1)!, 'wav')
        return {}
      }
      if (command === base.paths.whisper) return void whisperJson(args, 'es', ['Hola'])
      return { code: 1 }
    }, calls)
    const post = await readLink('https://www.instagram.com/reel/Dg_YEJhhDl-/', ON, deps(base, run, fakeFetch({})))
    expect(post.transcript).toEqual({ source: 'whisper', language: 'es', text: 'Hola' })
    expect(calls.find((c) => c.command === 'ffmpeg' && c.args[0] !== '-version')!.args).toEqual(expect.arrayContaining(['-ar', '16000', '-ac', '1']))
  })

  it("says so when the audio can't be decoded, rather than guessing", async () => {
    const base = setup({ whisper: true })
    const run = fakeRun((command, args) => {
      if (args.includes('-J')) return { stdout: JSON.stringify(REEL_INFO) }
      if (args.includes('-f') && command === base.paths.ytdlp) return void audioDownload(args, 'webm')
      return { code: 1 } // afconvert fails, and there's no ffmpeg anywhere
    })
    const post = await readLink('https://www.instagram.com/reel/Dg_YEJhhDl-/', ON, deps(base, run, fakeFetch({}), true, 'darwin'))
    expect(post.transcript).toBeUndefined()
    expect(post.notes.join(' ')).toMatch(/No transcript: macOS couldn't open the video's webm audio, and ffmpeg, which could, isn't installed/)
  })

  it("on Linux without ffmpeg, it says transcribing needs it", async () => {
    const base = setup({ whisper: true })
    const calls: Call[] = []
    const run = fakeRun((command, args) => {
      if (args.includes('-J')) return { stdout: JSON.stringify(REEL_INFO) }
      if (args.includes('-f') && command === base.paths.ytdlp) return void audioDownload(args)
      return { code: 1 }
    }, calls)
    const post = await readLink('https://www.instagram.com/reel/Dg_YEJhhDl-/', ON, deps(base, run, fakeFetch({}), true, 'linux'))
    expect(post.notes.join(' ')).toMatch(/needs ffmpeg, which isn't installed/)
    expect(calls.some((c) => c.command === 'afconvert')).toBe(false)
  })

  it('a video with no speech says Whisper heard none, and a failing Whisper says why', async () => {
    const base = setup({ whisper: true })
    let fail = false
    const run = fakeRun((command, args) => {
      if (args.includes('-J')) return { stdout: JSON.stringify(REEL_INFO) }
      if (args.includes('-f') && command === base.paths.ytdlp) return void audioDownload(args)
      if (command === 'afconvert') return void writeFileSync(args.at(-1)!, 'wav')
      if (command === base.paths.whisper) {
        if (fail) return { code: 3, stderr: 'whisper_init: failed to load model\nerror: failed to initialize whisper context' }
        return void whisperJson(args, 'en', []) // the speech detector found nothing to transcribe
      }
      return { code: 1 }
    })
    const quiet = await readLink('https://www.instagram.com/reel/Dg_YEJhhDl-/', ON, deps(base, run, fakeFetch({})))
    expect(quiet.transcript).toBeUndefined()
    expect(quiet.notes).toContain('Whisper heard no speech in the video.')
    fail = true
    const broken = await readLink('https://www.instagram.com/reel/Dg_YEJhhDl-/', ON, deps(base, run, fakeFetch({})))
    expect(broken.notes.join(' ')).toMatch(/No transcript: Whisper failed: error: failed to initialize whisper context/)
  })

  it("with an old Python Whisper but no whisper.cpp, it says Whisper isn't installed and runs nothing", async () => {
    const base = setup()
    mkdirSync(join(base.paths.root, 'whisper', 'venv', 'bin'), { recursive: true })
    writeFileSync(join(base.paths.root, 'whisper', 'venv', 'bin', 'python'), '')
    const calls: Call[] = []
    const run = fakeRun((_c, args) => (args.includes('-J') ? { stdout: JSON.stringify(REEL_INFO) } : { code: 1 }), calls)
    const post = await readLink('https://www.instagram.com/reel/Dg_YEJhhDl-/', ON, deps(base, run, fakeFetch({})))
    expect(post.notes.join(' ')).toMatch(/Whisper isn't installed yet/)
    expect(calls).toHaveLength(1)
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

describe("the user's own computer", () => {
  // The whole tool with its real fetch, as Kothar runs it, and a server on this computer.
  it("isn't read, however the address is written, and never gets a request", async () => {
    let requests = 0
    const server = createServer((_request, response) => {
      requests++
      response.writeHead(200, { 'content-type': 'text/plain' }).end('A private page on this computer, long enough to pass for a real one.')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const root = mkdtempSync(join(tmpdir(), 'link-reader-tool-'))
      cleanups.push(root)
      const host = { storage: { dir: join(root, 'ext') }, space: () => ({ id: 'space1' }), chatStorage: (id: string) => ({ dir: join(root, 'chats', id) }), run: async () => ({ code: 1, stdout: '', stderr: '' }), extensionEnabled: () => false }
      const { port } = server.address() as AddressInfo
      for (const address of ['127.0.0.1', '[::ffff:127.0.0.1]', '2130706433', 'localhost']) {
        const result = (await createLinkReader().tools![0]!.run({ url: `http://${address}:${port}/` }, { caller: { id: 'space1', name: 's', engine: 'fake' }, values: {}, host: host as never })) as { isError?: boolean; content: { text?: string }[] }
        expect(result.isError).toBe(true)
        expect(result.content[0]!.text).toMatch(/isn't a public address/)
      }
      expect(requests).toBe(0)
    } finally {
      server.close()
    }
  })

  it("yt-dlp gets no reader for other addresses, so a post can't send it to one", async () => {
    const args = ytdlpArgs({ paths: pathsOf('/x') }, 'x', ['u'])
    expect(args[args.indexOf('--use-extractors') + 1]).toBe('default,-generic')
  })

  it("a share link yt-dlp doesn't know is followed to its post, and nowhere else", async () => {
    const run = fakeRun((_c, args) => (args.at(-1)!.includes('/p/DgYNfWAIOp2') ? { stdout: JSON.stringify(CAROUSEL_INFO) } : { code: 1, stderr: `ERROR: No suitable extractor found for URL ${args.at(-1)}` }))
    const to = (url: string) => fakeFetch({ 'https://www.instagram.com/share/': { body: 'x', url } })
    const post = await readLink('https://www.instagram.com/share/p/BAx1', { ...ON, pictures: false }, deps(setup(), run, to('https://www.instagram.com/p/DgYNfWAIOp2/')))
    expect(post).toMatchObject({ items: 2, author: 'Asian Students in America' })
    await expect(readLink('https://www.instagram.com/share/p/BAx1', ON, deps(setup(), run, to('https://example.com/p/DgYNfWAIOp2/')))).rejects.toMatchObject({ kind: 'unsupported' })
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

  const redditPost = (data: object) => ({ type: 'application/json', body: JSON.stringify([{ data: { children: [{ kind: 't3', data: { title: 'A gull', author: 'ferris', ...data } }] } }]) })
  const GULLS = 'https://www.reddit.com/r/birds/comments/1abcd3/gull/'

  it("says which of a Reddit post's pictures are missing", async () => {
    const gallery = redditPost({
      gallery_data: { items: [{ media_id: 'a' }, { media_id: 'b' }, { media_id: 'c' }] },
      media_metadata: { a: { s: { u: 'https://preview.redd.it/a.jpg' } }, b: { s: { u: 'https://preview.redd.it/b.jpg' } }, c: { status: 'failed' } },
    })
    const some = await readLink(GULLS, ON, deps(setup(), fakeRun(() => {}), fakeFetch({ 'https://www.reddit.com/': gallery, 'https://preview.redd.it/a.jpg': { type: 'image/jpeg', body: JPEG } })))
    expect(some.pictures).toHaveLength(1)
    expect(some.notes).toEqual(["2 pictures couldn't be downloaded."])

    const single = redditPost({ url_overridden_by_dest: 'https://i.redd.it/gull.png' })
    const none = await readLink(GULLS, ON, deps(setup(), fakeRun(() => {}), fakeFetch({ 'https://www.reddit.com/': single, 'https://i.redd.it/': { status: 403, body: 'no' } })))
    expect(none.notes).toEqual(["1 picture couldn't be downloaded."])
  })

  it("says so when a Reddit video can't be fetched because yt-dlp isn't installed", async () => {
    const post = await readLink(GULLS, ON, deps(setup({ ytdlp: false }), fakeRun(() => {}), fakeFetch({ 'https://www.reddit.com/': redditPost({ is_video: true }) })))
    expect(post).toMatchObject({ kind: 'video', title: 'A gull' })
    expect(post.notes).toEqual(["Couldn't get the video's sound: yt-dlp isn't installed yet (Settings → Link Reader → Install), so videos and posts can't be read (web pages can)."])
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

// What Kothar is told when a read fails for want of a program (host.setupNeeded), through the tool as Kothar runs it.
describe("telling the user about yt-dlp and Whisper", () => {
  const VIDEO = 'https://youtu.be/jNQXAC9IVRw'
  const SILENT = { ...YOUTUBE_INFO, subtitles: {}, automatic_captions: {}, formats: [] }
  const UNCAPTIONED = { ...YOUTUBE_INFO, subtitles: {}, automatic_captions: {} }
  const STALE = 'ERROR: unable to download video data: HTTP Error 403: Forbidden'
  const BOT = "[youtube] jNQXAC9IVRw: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies"
  const reads = (info: object, stderr = '') => (_c: string, args: string[]) => (args.includes('-J') ? { stdout: JSON.stringify(info), stderr } : { code: 1, stderr: STALE })

  type Told = { reason: string; name?: string; message?: string }
  type Options = { url?: string; ytdlp?: boolean; whisper?: boolean; run?: Parameters<typeof fakeRun>[0]; routes?: Record<string, Route>; values?: object; input?: object; host?: object; older?: boolean }
  async function read({ url = VIDEO, run = () => {}, routes = {}, values = {}, input = {}, host = {}, older = false, ...programs }: Options) {
    const base = setup(programs)
    const told: Told[] = []
    const context = {
      storage: { dir: base.paths.root },
      space: () => ({ id: 'space1' }),
      chatStorage: () => ({ dir: join(base.dir, '..') }),
      run: fakeRun(run),
      extensionEnabled: () => false,
      ...(!older && { setupNeeded: (problem: Told) => void told.push(problem) }),
      ...host,
    }
    const tool = createLinkReader({ fetch: fakeFetch(routes) }).tools![0]!
    const result = (await tool.run({ url, ...input }, { caller: { id: 'space1', name: 's', engine: 'fake' }, values: { transcribe: true, ...values }, host: context as never })) as { isError?: boolean; content: { text?: string }[] }
    return { told, failed: result.isError === true, text: result.content[0]!.text!, dir: base.dir }
  }

  it('no yt-dlp: the user is told an agent wanted it, and the agent how the user gets it', async () => {
    const { told, failed, text } = await read({ ytdlp: false })
    expect(told).toEqual([{ reason: 'missing', message: 'An agent tried to read a video on YouTube.' }])
    expect(failed).toBe(true)
    expect(text).toMatch(/yt-dlp isn't installed yet/)
    expect(text).toMatch(/press Download on Link Reader's card in Kothar's Inbox/)
  })

  it('no Whisper: the read still works, and both are told', async () => {
    const { told, failed, text, dir } = await read({ run: reads(UNCAPTIONED) })
    expect(told).toEqual([{ reason: 'missing', message: 'An agent tried to read a video without captions.' }])
    expect(failed).toBe(false)
    expect(text).toMatch(/Whisper isn't installed yet/)
    expect(text).toMatch(/press Download on Link Reader's card in Kothar's Inbox/)
    expect(JSON.parse(readFileSync(join(dir, 'youtube-jNQXAC9IVRw', 'read.json'), 'utf8'))).not.toHaveProperty('needs')
  })

  it('Whisper is asked for only when it would have been used', async () => {
    for (const options of [{ values: { transcribe: false } }, { input: { transcribe: false } }, { run: reads({ ...UNCAPTIONED, duration: 5 * 3600 }) }, { run: reads(SILENT) }]) {
      expect((await read({ run: reads(UNCAPTIONED), ...options })).told).toEqual([])
    }
  })

  it("a Reddit video's sound needs yt-dlp, and the post is still read", async () => {
    const post = { type: 'application/json', body: JSON.stringify([{ data: { children: [{ kind: 't3', data: { title: 'A gull', author: 'ferris', is_video: true } }] } }]) }
    const { told, failed, text } = await read({ ytdlp: false, url: 'https://www.reddit.com/r/birds/comments/1abcd3/gull/', routes: { 'https://www.reddit.com/': post } })
    expect(told).toEqual([{ reason: 'missing', message: 'An agent tried to read a post on Reddit.' }])
    expect(failed).toBe(false)
    expect(text).toMatch(/Kothar's Inbox/)
  })

  it('yt-dlp out of date: when the details, the sound, or the sound yt-dlp only warned about fail', async () => {
    const outdated = [{ reason: 'outdated', name: 'yt-dlp', message: "An agent couldn't read a video on YouTube." }]
    expect((await read({ run: () => ({ code: 1, stderr: `ERROR: ${BOT}` }) })).told).toEqual(outdated)
    expect((await read({ whisper: true, run: reads(UNCAPTIONED) })).told).toEqual(outdated)
    const warned = await read({ whisper: true, run: reads(SILENT, `WARNING: ${BOT}\n`) })
    expect(warned.told).toEqual(outdated)
    expect(warned.text).not.toMatch(/has no sound/)
    expect(warned.text).toMatch(/not a bot/)
  })

  it("a failure of the video's own says nothing to the user", async () => {
    expect((await read({ run: () => ({ code: 1, stderr: "ERROR: [youtube] x: Private video. Sign in if you've been granted access" }) })).told).toEqual([])
    expect((await read({ whisper: true, run: reads(SILENT, 'WARNING: [youtube] This video is DRM protected') })).told).toEqual([])
    expect((await read({ url: 'https://nowhere.example/' })).told).toEqual([])
  })

  it("nothing is said when another way of reading it worked", async () => {
    const chrome = { url: VIDEO, title: 'Me at the zoo', text: 'All right, so here we are, in front of the elephants. The cool thing about these guys is their really long trunks.', login: false, listings: [] }
    const part = JSON.stringify(chrome)
    const callTool = async (_chat: string, name: string) => (name === 'browser_eval' ? JSON.stringify({ total: part.length, end: part.length, part }) : name === 'browser_open' ? 'Opened' : 'No tabs')
    const viaChrome = await read({ run: () => ({ code: 1, stderr: `ERROR: ${BOT}` }), host: { extensionEnabled: () => true, callTool } })
    expect(viaChrome.failed).toBe(false)
    expect(viaChrome.told).toEqual([])
    // The same read, when Chrome can't get it either.
    const neither = await read({ run: () => ({ code: 1, stderr: `ERROR: ${BOT}` }), host: { extensionEnabled: () => true, callTool: async () => Promise.reject(new Error('Chrome is closed')) } })
    expect(neither.failed).toBe(true)
    expect(neither.told).toHaveLength(1)

    // X's own embed has the post's text, with yt-dlp stale or not installed at all.
    const oembed = { 'https://publish.twitter.com/oembed': { type: 'application/json', body: JSON.stringify({ html: '<blockquote><p>just setting up my twttr</p></blockquote>', author_name: 'jack' }) } }
    for (const ytdlp of [true, false]) {
      const x = await read({ url: 'https://x.com/jack/status/20', ytdlp, run: () => ({ code: 1, stderr: 'ERROR: [twitter] 20: Unable to extract guest token' }), routes: oembed })
      expect(x).toMatchObject({ failed: false, told: [] })
    }
  })

  it('never says which link or video it was', async () => {
    for (const options of [{ ytdlp: false }, { run: reads(UNCAPTIONED) }, { run: () => ({ code: 1, stderr: `ERROR: ${BOT}` }) }]) {
      const { told } = await read(options)
      expect(told).toHaveLength(1)
      expect(JSON.stringify(told)).not.toMatch(/jNQXAC9IVRw|https?:|zoo|jawed/)
      expect(told[0]!.message!.length).toBeLessThanOrEqual(160)
    }
  })

  it('Kothar 0.6.2 and older, without setupNeeded, get the answers they always did', async () => {
    const missing = await read({ ytdlp: false, older: true })
    expect(missing.text).toMatch(/Ask the user to open Settings → Link Reader and press Install\.$/)
    const whisper = await read({ run: reads(UNCAPTIONED), older: true })
    expect(whisper.failed).toBe(false)
    const stale = await read({ run: () => ({ code: 1, stderr: `ERROR: ${BOT}` }), older: true })
    expect(stale.failed).toBe(true)
    for (const { text } of [missing, whisper, stale]) expect(text).not.toMatch(/Inbox/)
  })

  it("a Kothar that refuses the call doesn't cost the agent its answer", async () => {
    const setupNeeded = () => {
      throw new Error('refused')
    }
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { failed, text } = await read({ run: reads(UNCAPTIONED), host: { setupNeeded } })
    expect(logged).toHaveBeenCalledOnce()
    logged.mockRestore()
    expect(failed).toBe(false)
    expect(text).toMatch(/Me at the zoo/)
  })
})
