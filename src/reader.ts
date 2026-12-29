// Reading one link: the site's own route (yt-dlp for videos and posts, Reddit's public JSON, X's oEmbed, a plain fetch
// for web pages), captions or a local transcript for videos, and pictures saved where the agent can look at them.
// Every route either returns real content or throws a ReadError saying why it couldn't.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { basename, join } from 'node:path'
import type { ExtensionRun } from '@kothar/extension-api'
import { captionText, pickTrack, type Tracks } from './captions.ts'
import { INBOX_DOWNLOAD, pageProblem, ReadError, SETTINGS_PATH, soundlessProblem, ytdlpProblem, type Needs } from './honest.ts'
import { instagramCode, isMarket, parseLink, readIdOf, siteOf, type Site } from './sites.ts'
import type { BrowserRoute } from './browser.ts'
import type { Listing } from './extract.ts'
import type { Fetch } from './public-fetch.ts'
import { BROWSER_HELPS, NAVIGATION_HEADERS, readMarketplace, readViaBrowser } from './market.ts'
import { formatPost } from './format.ts'
import { findProgram } from './setup.ts'
import { keepRead, savedRead, shareRead } from './store.ts'
import { whisperArgs, whisperReady, type Paths } from './tools.ts'
import { fetchPage, readHtml, readWebPage, textOf, USER_AGENT } from './web.ts'
import { parseHTML } from 'linkedom'

export type Counts = { views?: number; likes?: number; comments?: number; shares?: number; score?: number }

export type Transcript = { source: 'captions' | 'auto-captions' | 'whisper'; language?: string; text: string }

export type Post = {
  site: Site
  url: string
  id: string // the read's id, the folder it's kept in
  kind: 'video' | 'pictures' | 'post' | 'page' | 'listing' | 'listings'
  title?: string
  caption?: string
  author?: string
  handle?: string
  date?: string // ISO
  counts: Counts
  durationSeconds?: number
  items?: number // a carousel's pictures and videos
  text?: string // a page's or a post's text
  comments?: { author?: string; text: string; score?: number }[]
  transcript?: Transcript
  listing?: Listing // a marketplace listing's details
  listings?: Listing[] // a marketplace search page's listings
  pictures: string[] // absolute paths, in the read's folder
  notes: string[] // what's missing and why, in plain words
  needs?: Needs // what of Link Reader's own the missing part needed, for the user to hear of; not kept with the read
}

export type ReadOptions = { transcribe: boolean; pictures: boolean }

export type Deps = {
  run: ExtensionRun
  fetch: Fetch
  paths: Paths
  dir: string // the space's link-reader folder: each read gets <dir>/<read id>/
  transcribeOn: boolean // the setting
  node?: string // a Node binary yt-dlp may use for YouTube's player code
  os?: NodeJS.Platform // which way audio is decoded: macOS's own afconvert, else ffmpeg
  now?: () => Date
  inbox?: boolean // this Kothar shows the user a card with a Download button for a program that's missing
  browser?: BrowserRoute // reading in the user's Chrome when a plain read can't; none in a test that doesn't give one
}

export const MAX_PICTURES = 20
export const MAX_TRANSCRIBE_SECONDS = 3 * 60 * 60
const YTDLP_TIMEOUT_MS = 120_000

const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
const str = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined)
const isoOf = (seconds: unknown, ymd?: unknown) => {
  const t = num(seconds)
  if (t) return new Date(t * 1000).toISOString()
  const d = str(ymd)
  return d && /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : undefined
}

// yt-dlp, held to public content: no config files (a user's config could add cookies), no cookies, no browser logins,
// its cache in Link Reader's folder, and only a local Node for YouTube's player code (never a remote download).
// yt-dlp follows redirects by itself. It's kept to the sites it has a reader for: without "generic", its reader for any
// other address, a post can't send it on to one on the user's own network.
export function ytdlpArgs(deps: Pick<Deps, 'paths' | 'node'>, site: Site, extra: string[]): string[] {
  return [
    '--ignore-config',
    '--no-cookies',
    '--no-cookies-from-browser',
    '--cache-dir',
    deps.paths.cache,
    '--socket-timeout',
    '20',
    '--use-extractors',
    'default,-generic',
    '--no-progress',
    '--no-color',
    ...(deps.node ? ['--js-runtimes', `node:${deps.node}`] : []),
    ...(site === 'youtube' ? ['--no-playlist'] : []),
    ...extra,
  ]
}

type Info = Record<string, unknown>

// A post's details, and everything yt-dlp said beside them.
export async function ytdlpInfo(deps: Deps, site: Site, url: string): Promise<{ info: Info; said: string }> {
  if (!existsSync(deps.paths.ytdlp)) throw new ReadError('setup', `yt-dlp isn't installed yet (${SETTINGS_PATH} → Install), so videos and posts can't be read (web pages can)`, { needs: 'yt-dlp' })
  const { code, stdout, stderr } = await deps.run(deps.paths.ytdlp, ytdlpArgs(deps, site, ['-J', '--ignore-no-formats-error', url]), { timeoutMs: YTDLP_TIMEOUT_MS })
  if (code !== 0 || !stdout.trim().startsWith('{')) throw ytdlpProblem(stderr, code)
  try {
    return { info: JSON.parse(stdout) as Info, said: stderr }
  } catch {
    throw new ReadError('failed', "yt-dlp's answer wasn't readable")
  }
}

// The details, and the address they were found at. Some links a site hands out (instagram.com/share/…, instagr.am,
// m.tiktok.com) only redirect to the post, and yt-dlp's site readers don't know them, so those redirects are followed here.
async function findPost(deps: Deps, site: Site, url: string): Promise<{ info: Info; said: string; address: string }> {
  try {
    return { ...(await ytdlpInfo(deps, site, url)), address: url }
  } catch (error) {
    if (!(error instanceof ReadError) || error.kind !== 'unsupported') throw error
    const { finalUrl } = await fetchPage(deps.fetch, url, undefined, NAVIGATION_HEADERS).catch(() => ({ finalUrl: url }))
    if (finalUrl === url || siteOf(new URL(finalUrl)) !== site) throw error
    return { ...(await ytdlpInfo(deps, site, finalUrl)), address: finalUrl }
  }
}

type Format = { format_id?: string; vcodec?: string; acodec?: string; url?: string }
type Thumb = { url?: string; width?: number; height?: number; preference?: number; id?: string }

const formatsOf = (info: Info) => (Array.isArray(info.formats) ? (info.formats as Format[]) : [])
const hasVideo = (info: Info) => formatsOf(info).some((f) => (f.vcodec && f.vcodec !== 'none') || (f.acodec && f.acodec !== 'none') || (!f.vcodec && !f.acodec && f.url))
const hasAudio = (info: Info) => formatsOf(info).some((f) => f.acodec !== 'none' && !(f.acodec === undefined && f.vcodec === 'none'))

// The largest picture yt-dlp lists for a post: the one without a size or crop in its address (Instagram's full size),
// else the widest, else the last (yt-dlp lists them smallest first).
export function bestThumbnail(info: Info): string | undefined {
  const thumbs = (Array.isArray(info.thumbnails) ? (info.thumbnails as Thumb[]) : []).filter((t) => t.url)
  if (!thumbs.length) return str(info.thumbnail)
  const sized = (u: string) => /[_/](?:s|p)\d+x\d+|c\d+\.\d+\.\d+\.\d+/.test(u)
  const full = thumbs.filter((t) => !sized(t.url!))
  const pool = full.length ? full : thumbs
  const widest = pool.filter((t) => t.width).sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]
  return (widest ?? pool[pool.length - 1])!.url
}

function postFromInfo(info: Info, site: Site, url: string, id: string): Post {
  const entries = Array.isArray(info.entries) ? (info.entries as Info[]) : []
  const caption = str(info.description)
  const title = str(info.title)
  // yt-dlp names captionless Instagram posts "Video by …"/"Post by …": not a real title.
  const realTitle = title && !/^(?:Video|Post|Photo|Reel) by /.test(title) && !(caption ?? '').startsWith(title.replace(/(?:\.\.\.|…)$/, '')) ? title : undefined
  const counts: Counts = { views: num(info.view_count), likes: num(info.like_count), comments: num(info.comment_count), shares: num(info.repost_count) }
  // yt-dlp's uploader and channel are a display name and a handle, in an order that depends on the site (Instagram's
  // uploader is the name, TikTok's the handle). A handle has no spaces; a numeric id is neither.
  const names = [str(info.uploader), str(info.channel), str(info.uploader_id)].filter((n): n is string => !!n && !/^\d+$/.test(n))
  const handle = names.find((n) => /^@?[\w.]+$/.test(n))
  const author = names.find((n) => n !== handle) ?? handle
  // A video yt-dlp found no formats for (YouTube without a JS runtime, say) is still a video.
  const video = entries.length ? entries.some(hasVideo) : hasVideo(info) || site === 'youtube' || num(info.duration) !== undefined
  return {
    site,
    url,
    id,
    kind: entries.length ? (video ? 'post' : 'pictures') : video ? 'video' : site === 'instagram' || site === 'tiktok' ? 'pictures' : 'post',
    title: site === 'youtube' ? title : realTitle,
    caption,
    author,
    handle: handle && handle !== author ? handle.replace(/^@/, '') : undefined,
    date: isoOf(info.timestamp, info.upload_date),
    counts,
    durationSeconds: num(info.duration),
    ...(entries.length && { items: entries.length }),
    pictures: [],
    notes: [],
  }
}

// One caption track, fetched straight from the site. Failing to get captions isn't failing the read: the post's other
// details are still real, so it's a note.
async function captionsOf(deps: Deps, info: Info, post: Post): Promise<boolean> {
  const pick = pickTrack(info.subtitles as Tracks | undefined, info.automatic_captions as Tracks | undefined, str(info.language))
  if (!pick) return false
  try {
    const { status, body } = await fetchPage(deps.fetch, pick.track.url, '*/*')
    if (status === 429) {
      post.notes.push('The site rate-limited the captions request, so there are no captions this time.')
      return false
    }
    if (status >= 400) {
      post.notes.push(`The captions request failed (${status}).`)
      return false
    }
    const text = captionText(pick.track.ext, body)
    if (!text) return false
    post.transcript = { source: pick.auto ? 'auto-captions' : 'captions', language: pick.language, text }
    return true
  } catch (error) {
    post.notes.push(`Couldn't get the captions: ${(error as Error).message}.`)
    return false
  }
}

// Turns the downloaded audio into the 16 kHz mono WAV whisper.cpp reads. On a Mac, its own afconvert does it (AAC in
// .m4a or .mp4, and MP3), with nothing to install; otherwise, or for a format afconvert can't open, ffmpeg if the
// computer has it.
async function toWav(deps: Deps, input: string, wav: string) {
  const mac = (deps.os ?? process.platform) === 'darwin'
  if (mac) {
    const got = await deps.run('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', input, wav], { timeoutMs: 10 * 60_000 }).catch(() => undefined)
    if (got?.code === 0) return
  }
  const found = await findProgram(deps.run, 'ffmpeg', ['-version'])
  const got = found
    ? await deps.run(found, ['-nostdin', '-loglevel', 'error', '-y', '-i', input, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav], { timeoutMs: 10 * 60_000 })
    : undefined
  if (got?.code === 0) return
  const kind = input.split('.').pop()
  throw new ReadError(
    'failed',
    got
      ? `couldn't turn the video's ${kind} audio into a form Whisper reads: ${got.stderr.trim().split('\n').pop()}`
      : mac
        ? `macOS couldn't open the video's ${kind} audio, and ffmpeg, which could, isn't installed`
        : "turning a video's audio into a form Whisper reads needs ffmpeg, which isn't installed",
  )
}

// One transcription at a time: Whisper takes every core it can get.
let whisperQueue: Promise<unknown> = Promise.resolve()

async function transcribe(deps: Deps, url: string, site: Site, readDir: string, item?: number): Promise<Transcript> {
  const tmp = join(readDir, `.audio-${process.pid}-${Date.now()}`)
  mkdirSync(tmp, { recursive: true })
  try {
    const args = ytdlpArgs(deps, site, [
      '-f',
      // AAC first: macOS opens it without ffmpeg.
      'ba[ext=m4a]/ba[acodec^=mp4a]/ba/wa/w[acodec!=none]/b',
      '--max-filesize',
      '600M',
      ...(item ? ['--playlist-items', String(item)] : ['--no-playlist']),
      '-o',
      join(tmp, 'audio.%(ext)s'),
      url,
    ])
    const got = await deps.run(deps.paths.ytdlp, args, { timeoutMs: 15 * 60_000 })
    if (got.code !== 0) throw ytdlpProblem(got.stderr, got.code)
    const audio = readdirSync(tmp).find((name) => name.startsWith('audio.') && !name.endsWith('.part'))
    if (!audio) throw new ReadError('failed', 'yt-dlp downloaded no audio')
    const wav = join(tmp, 'speech.wav')
    await toWav(deps, join(tmp, audio), wav)
    const out = join(tmp, 'transcript')
    const threads = Math.min(8, availableParallelism())
    const job = whisperQueue.then(() => deps.run(deps.paths.whisper, whisperArgs(deps.paths, wav, out, threads), { timeoutMs: 60 * 60_000 }))
    whisperQueue = job.catch(() => {})
    const { code, stderr } = await job
    if (code !== 0) throw new ReadError('failed', `Whisper failed: ${stderr.trim().split('\n').pop() || `exit ${code}`}`)
    if (!existsSync(`${out}.json`)) throw new ReadError('failed', 'Whisper finished without writing a transcript')
    const result = JSON.parse(readFileSync(`${out}.json`, 'utf8')) as { result?: { language?: string }; transcription?: { text?: string }[] }
    const text = (result.transcription ?? []).map((s) => (s.text ?? '').trim()).filter(Boolean).join(' ')
    return { source: 'whisper', language: result.result?.language, text }
  } finally {
    // The audio is only for the transcript.
    rmSync(tmp, { recursive: true, force: true })
  }
}

// A note for a part of the post that's missing because a program is, and where the user gets it.
function noteMissing(deps: Deps, post: Post, needs: Needs | undefined, note: string) {
  post.needs = needs
  post.notes.push(needs && needs !== 'newer yt-dlp' && deps.inbox ? `${note} The user can ${INBOX_DOWNLOAD}.` : note)
}

// said: what yt-dlp said beside the details.
async function transcriptFor(deps: Deps, options: ReadOptions, { info, said }: { info: Info; said: string }, post: Post, url: string, readDir: string, item?: number) {
  if (await captionsOf(deps, info, post)) return
  if (!options.transcribe) return void post.notes.push('No captions, and transcription was turned off for this read.')
  if (!hasAudio(info) && !item) {
    const problem = soundlessProblem(said)
    return noteMissing(deps, post, problem?.needs, `No captions, and ${problem?.message ?? 'the video has no sound to transcribe'}.`)
  }
  if (!deps.transcribeOn) return void post.notes.push("No captions. Transcription is off in Link Reader's settings (Transcribe videos without captions), so there's no transcript.")
  if ((post.durationSeconds ?? 0) > MAX_TRANSCRIBE_SECONDS) return void post.notes.push(`No captions, and at ${Math.round(post.durationSeconds! / 60)} minutes the video is too long to transcribe here.`)
  if (!whisperReady(deps.paths)) return noteMissing(deps, post, 'whisper', `No captions, and Whisper isn't installed yet (${SETTINGS_PATH} → Install), so there's no transcript.`)
  try {
    const transcript = await transcribe(deps, url, post.site, readDir, item)
    if (transcript.text) post.transcript = transcript
    else post.notes.push('Whisper heard no speech in the video.')
  } catch (error) {
    noteMissing(deps, post, error instanceof ReadError ? error.needs : undefined, `No transcript: ${(error as Error).message}.`)
  }
}

const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic' }

async function savePicture(deps: Deps, url: string, readDir: string, n: number): Promise<string | undefined> {
  const response = await deps.fetch(url, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(30_000) })
  const type = (response.headers.get('content-type') ?? '').split(';')[0]!.trim()
  if (!response.ok || !type.startsWith('image/')) return undefined
  const file = join(readDir, `picture-${n}.${EXT[type] ?? 'jpg'}`)
  writeFileSync(file, Buffer.from(await response.arrayBuffer()))
  return file
}

// Picture addresses from Instagram's public embed page, when yt-dlp lists none.
export function embedPictures(html: string): string[] {
  const unescape = (s: string) => s.replace(/\\u0026/g, '&').replace(/\\\//g, '/').replace(/&amp;/g, '&')
  const found = new Set<string>()
  for (const m of html.matchAll(/\\?"display_url\\?"\s*:\s*\\?"(https:[^"\\]*(?:\\.[^"\\]*)*)\\?"/g)) found.add(unescape(m[1]!))
  if (!found.size) for (const m of html.matchAll(/class="EmbeddedMediaImage"[^>]*\ssrc="([^"]+)"/g)) found.add(unescape(m[1]!))
  return [...found]
}

async function picturesOf(deps: Deps, info: Info, post: Post, url: URL, readDir: string) {
  const entries = Array.isArray(info.entries) ? (info.entries as Info[]) : [info]
  const stills = entries.filter((entry) => !hasVideo(entry))
  let addresses = stills.map(bestThumbnail).filter((u): u is string => !!u)
  if (!addresses.length && post.site === 'instagram') {
    const code = instagramCode(url)
    if (code) {
      try {
        const { body, status } = await fetchPage(deps.fetch, `https://www.instagram.com/p/${code}/embed/captioned/`)
        if (status < 400) addresses = embedPictures(body)
      } catch {}
    }
  }
  if (!addresses.length) return void post.notes.push("Couldn't find the post's pictures.")
  await savePictures(deps, addresses, post, readDir)
}

// Saves a post's pictures, and notes the ones that are missing. unlisted: pictures the site says the post has without
// saying where they are.
async function savePictures(deps: Deps, addresses: string[], post: Post, readDir: string, unlisted = 0) {
  if (addresses.length > MAX_PICTURES) post.notes.push(`The post has ${addresses.length + unlisted} pictures; only the first ${MAX_PICTURES} were saved.`)
  let failed = unlisted
  for (const [i, address] of addresses.slice(0, MAX_PICTURES).entries()) {
    try {
      const file = await savePicture(deps, address, readDir, i + 1)
      if (file) post.pictures.push(file)
      else failed++
    } catch {
      failed++
    }
  }
  if (failed) post.notes.push(failed === 1 ? "1 picture couldn't be downloaded." : `${failed} pictures couldn't be downloaded.`)
}

async function readWithYtdlp(deps: Deps, options: ReadOptions, url: URL, site: Site, id: string, readDir: string): Promise<Post> {
  const { info, said, address } = await findPost(deps, site, url.href)
  const post = postFromInfo(info, site, url.href, id)
  const entries = Array.isArray(info.entries) ? (info.entries as Info[]) : []
  if (entries.length) {
    if (options.pictures) await picturesOf(deps, info, post, new URL(address), readDir)
    // A carousel's videos: the first few get transcripts, in order.
    const videos = entries.map((entry, i) => [entry, i + 1] as const).filter(([entry]) => hasVideo(entry))
    if (videos.length) {
      const [entry, n] = videos[0]!
      await transcriptFor(deps, options, { info: entry, said }, post, address, readDir, n)
      if (post.transcript) post.notes.push(`The transcript is of item ${n}${videos.length > 1 ? ` (the post has ${videos.length} videos; only the first is transcribed)` : ''}.`)
    }
  } else if (post.kind === 'video') {
    await transcriptFor(deps, options, { info, said }, post, address, readDir)
  } else if (options.pictures) {
    await picturesOf(deps, info, post, new URL(address), readDir)
  }
  if (!post.caption && !post.title && !post.transcript && !post.pictures.length) throw new ReadError('empty', 'the post came back with no caption, text, transcript or pictures', { needs: post.needs })
  return post
}

// Reddit: the post's public JSON (append .json). Reddit often blocks readers that aren't signed in; that's a failure.
async function readReddit(deps: Deps, options: ReadOptions, url: URL, id: string, readDir: string): Promise<Post> {
  const jsonUrl = new URL(url.href)
  if (jsonUrl.hostname.endsWith('redd.it')) throw new ReadError('unsupported', 'short redd.it links need the full reddit.com link')
  jsonUrl.hostname = 'www.reddit.com'
  jsonUrl.pathname = `${jsonUrl.pathname.replace(/\/$/, '')}.json`
  jsonUrl.search = '?raw_json=1&limit=20'
  const { status, finalUrl, contentType, body } = await fetchPage(deps.fetch, jsonUrl.href, 'application/json')
  if (!contentType.includes('json')) {
    const page = readHtml(body, finalUrl)
    throw pageProblem({ status, finalUrl, title: page.title, text: page.text }) ?? new ReadError('blocked', `Reddit answered with a web page (${status}) instead of the post`)
  }
  if (status >= 400) throw pageProblem({ status, finalUrl, text: '' }) ?? new ReadError('failed', `Reddit answered ${status}`)
  type Thing = { kind: string; data: Record<string, unknown> }
  const data = JSON.parse(body) as { data?: { children?: Thing[] } }[] | { data?: { children?: Thing[] } }
  const listings = Array.isArray(data) ? data : [data]
  const p = listings[0]?.data?.children?.[0]?.data
  if (!p) throw new ReadError('not-found', 'Reddit returned no post for this link')
  const post: Post = {
    site: 'reddit',
    url: url.href,
    id,
    kind: p.is_video ? 'video' : 'post',
    title: str(p.title),
    text: str(p.selftext),
    author: str(p.author) && `u/${p.author}`,
    handle: str(p.subreddit_name_prefixed),
    date: isoOf(p.created_utc),
    counts: { score: num(p.score), comments: num(p.num_comments) },
    comments: (listings[1]?.data?.children ?? [])
      .filter((c) => c.kind === 't1' && str(c.data.body))
      .slice(0, 20)
      .map((c) => ({ author: str(c.data.author), text: String(c.data.body).trim(), score: num(c.data.score) })),
    pictures: [],
    notes: [],
  }
  if (p.over_18) post.notes.push('Marked NSFW.')
  const link = str(p.url_overridden_by_dest)
  if (link && !link.includes('reddit.com') && !p.is_video && !/\.(?:jpe?g|png|gif|webp)$/i.test(link)) post.notes.push(`The post links to ${link}`)
  if (options.pictures) {
    const meta = (p.media_metadata ?? {}) as Record<string, { s?: { u?: string } }>
    const items = (p.gallery_data as { items?: { media_id: string }[] } | undefined)?.items ?? []
    const gallery = items.map((i) => meta[i.media_id]?.s?.u).filter((u): u is string => !!u)
    const single = link && /\.(?:jpe?g|png|gif|webp)$/i.test(link) ? [link] : []
    await savePictures(deps, [...gallery, ...single], post, readDir, items.length - gallery.length)
  }
  if (p.is_video && options.transcribe) {
    try {
      const { info, said, address } = await findPost(deps, 'reddit', url.href)
      post.durationSeconds = num(info.duration)
      await transcriptFor(deps, options, { info, said }, post, address, readDir)
    } catch (error) {
      noteMissing(deps, post, error instanceof ReadError ? error.needs : undefined, `Couldn't get the video's sound: ${(error as Error).message}.`)
    }
  }
  return post
}

// X: yt-dlp when the post has a video, else X's own public oEmbed, which gives the text, author and date.
async function readX(deps: Deps, options: ReadOptions, url: URL, id: string, readDir: string): Promise<Post> {
  if (!/\/status(?:es)?\/\d+/.test(url.pathname)) throw new ReadError('login', 'only single X posts can be read; profiles, searches and timelines need a sign-in')
  let ytdlpError: ReadError | undefined
  if (existsSync(deps.paths.ytdlp)) {
    try {
      const post = await readWithYtdlp(deps, options, url, 'x', id, readDir)
      if (post.kind === 'video' || post.pictures.length) return post
    } catch (error) {
      ytdlpError = error instanceof ReadError ? error : undefined
    }
  }
  const oembed = `https://publish.twitter.com/oembed?omit_script=1&dnt=1&url=${encodeURIComponent(url.href.replace('://x.com', '://twitter.com'))}`
  const { status, contentType, body } = await fetchPage(deps.fetch, oembed, 'application/json')
  if (status === 404) throw new ReadError('not-found', "X says the post doesn't exist, or it's from a private or suspended account")
  if (status === 403) throw new ReadError('private', 'X says the post is from a protected account')
  if (status >= 400 || !contentType.includes('json')) throw ytdlpError ?? new ReadError('failed', `X's oEmbed answered ${status}`)
  const data = JSON.parse(body) as { html?: string; author_name?: string; author_url?: string }
  const { document } = parseHTML(`<!doctype html><html><body>${data.html ?? ''}</body></html>`)
  const quote = document.querySelector('blockquote')
  const para = quote?.querySelector('p')
  const text = para ? textOf(para as unknown as Node) : ''
  const dateText = [...(quote?.querySelectorAll('a') ?? [])].pop()?.textContent?.trim()
  if (!text) throw new ReadError('empty', 'X gave no text for this post')
  return {
    site: 'x',
    url: url.href,
    id,
    kind: 'post',
    text,
    author: str(data.author_name),
    handle: data.author_url?.split('/').pop(),
    date: dateText && !Number.isNaN(Date.parse(dateText)) ? new Date(Date.parse(dateText)).toISOString().slice(0, 10) : undefined,
    counts: {},
    pictures: [],
    notes: ["X's public embed has no like or view counts."],
  }
}

async function readPage(deps: Deps, url: URL, id: string): Promise<Post> {
  const page = await readWebPage(deps.fetch, url.href)
  return {
    site: 'web',
    url: page.url,
    id,
    kind: 'page',
    title: page.title,
    caption: page.description,
    author: page.author ?? page.siteName,
    date: page.date,
    counts: {},
    text: page.text,
    pictures: [],
    notes: page.url !== url.href ? [`Redirected to ${page.url}`] : [],
  }
}

// The link's own route, else, signed in or past a bot check, the user's own Chrome, when they let it.
async function readFrom(deps: Deps, options: ReadOptions, url: URL, site: Site, id: string, readDir: string): Promise<Post> {
  try {
    if (site === 'web') return await readPage(deps, url, id)
    if (isMarket(site)) return await readMarketplace(deps.fetch, url, site, id)
    if (site === 'reddit') return await readReddit(deps, options, url, id, readDir)
    if (site === 'x') return await readX(deps, options, url, id, readDir)
    return await readWithYtdlp(deps, options, url, site, id, readDir)
  } catch (error) {
    if (!(error instanceof ReadError) || !BROWSER_HELPS.has(error.kind)) throw error
    return await readViaBrowser(deps.browser, url, site, id, error).catch((failure: unknown) => {
      // Neither way worked, so what the first one needed still stands.
      const { kind, message } = failure instanceof ReadError ? failure : new ReadError('failed', (failure as Error).message)
      throw new ReadError(kind, message, { needs: error.needs })
    })
  }
}

// Reads a link into <deps.dir>/<read id>/, replacing an earlier read of the same link once this one is complete. A
// failed read keeps nothing of its own and says when an earlier copy is still there (ReadError's saved).
export async function readLink(input: string, options: ReadOptions, deps: Deps): Promise<Post> {
  const url = parseLink(input)
  const site = siteOf(url)
  const id = readIdOf(url, site)
  const home = join(deps.dir, id)
  const sameRead = JSON.stringify([url.href, options.transcribe, options.pictures, deps.transcribeOn, deps.browser?.on])
  return shareRead(home, sameRead, async () => {
    try {
      return await keepRead(deps.dir, id, async (fresh) => {
        const post = await readFrom(deps, options, url, site, id, fresh)
        // Written in the new folder, but named as they will be once it's in place.
        post.pictures = post.pictures.map((file) => join(home, basename(file)))
        writeFileSync(join(fresh, 'read.md'), `${formatPost(post, home).full}\n`)
        const { needs: _, ...kept } = post
        writeFileSync(join(fresh, 'read.json'), `${JSON.stringify({ ...kept, readAt: (deps.now?.() ?? new Date()).toISOString() }, null, 2)}\n`)
        return post
      })
    } catch (error) {
      const { kind, message, needs } = error instanceof ReadError ? error : new ReadError('failed', (error as Error).message)
      throw new ReadError(kind, message, { saved: savedRead(deps.dir, id), needs })
    }
  })
}

// Total bytes of a folder, for the settings readout.
// Links count once, as links, so nothing linked is counted twice.
export function sizeOf(path: string): number {
  if (!existsSync(path)) return 0
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) return 0
  if (!stat.isDirectory()) return stat.size
  return readdirSync(path).reduce((sum, name) => sum + sizeOf(join(path, name)), 0)
}
