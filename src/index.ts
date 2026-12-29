// Link Reader: one tool, read_link, for web pages, YouTube, Instagram, TikTok, X and Reddit posts, and marketplace
// listings (Facebook Marketplace, Karrot, Kijiji, eBay); pages that need a sign-in are read in the user's own Chrome
// through Kothar's Browser, when it's connected and the setting is on.
//
// What it uses, and why (manifest.json's "uses"):
// - tools: the read_link tool; and host.callTool, which calls Browser's own tools (browser_open, browser_eval,
//   browser_tabs) for a page that needs a sign-in, as the chat's agent would.
// - settings: two switches, Transcribe videos without captions and Use Browser for pages that need sign-in, and the
//   page in Settings showing where its programs are.
// - setup: installs yt-dlp, and Whisper with its model when transcription is on, only when the user presses Install,
//   Download or Update; and host.setupNeeded, which tells the user when a read failed for want of one of them.
// - run: runs yt-dlp, Whisper (whisper.cpp's whisper-cli) and afconvert or ffmpeg to decode a video's audio; and, during
//   the install, tar, CMake and the computer's compiler to build whisper-cli.
// - network: fetches the page or post being read, its pictures and captions, the install's downloads, and yt-dlp's
//   latest version from GitHub when the user presses Update. Nothing else: no services in between, no
//   background calls.
// - files: saves pictures and transcripts (binary files host.storage can't write), and deletes the audio after.
// - readChats: host.space, to find the space a chat belongs to.
// - chatFiles: host.chatStorage, the space's own folder, where reads are kept.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { ChatSummary, Extension, ExtensionHost, McpToolResult } from '@kothar/extension-api'
import { formatPost } from './format.ts'
import { failureText, ReadError, type Needs } from './honest.ts'
import { megabytes } from './plain.ts'
import { isPublicSite, publicFetch, type Fetch } from './public-fetch.ts'
import { readLink, sizeOf, type Post } from './reader.ts'
import { createSetup, transcribeOn, updateYtdlp } from './setup.ts'
import { SETTING_LABEL } from './market.ts'
import { parseLink, SITE_NAMES, siteOf } from './sites.ts'
import { pathsOf } from './tools.ts'

export const ID = 'link-reader'
export const TOOL = 'read_link'
export const INLINE_PICTURES = 6

export const TOOL_DESCRIPTION =
  "Reads a link and returns what's there: a web page's text; a YouTube, Instagram, TikTok, X or Reddit post's caption, poster, date, counts and transcript (captions, or speech turned into text on this computer when a video has none); or a Facebook Marketplace, Karrot, Kijiji or eBay listing's title, price, condition, location, seller, date, description and photo links, or a search page's listings. A picture post's pictures are saved in the space's folder and shown to you. When a page needs a sign-in, blocks automated reading or needs JavaScript, it reads it in the user's own Chrome through Kothar's Browser, if that's connected; otherwise it fails and says why. Don't guess the content then. Reading a long video can take a few minutes."

// Where a chat's reads are kept: its space's folder (a subagent's reads stay after it reports), else its own.
function readsDir(host: ExtensionHost, caller: ChatSummary): string {
  const space = host.space(caller.id)?.id ?? caller.id
  return join(host.chatStorage(space).dir, ID)
}

const MIME: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }

// What the agent gets of a read kept in dir.
export function toolResult(post: Post, dir: string): McpToolResult {
  const { reply } = formatPost(post, dir)
  const pictures = post.pictures.slice(0, INLINE_PICTURES).flatMap((file) => {
    const mimeType = MIME[file.split('.').pop()!.toLowerCase()]
    return mimeType ? [{ type: 'image', data: readFileSync(file).toString('base64'), mimeType }] : []
  })
  const more = post.pictures.length > INLINE_PICTURES ? `\n\nThe first ${INLINE_PICTURES} pictures are shown below; open the rest from their paths.` : ''
  return { content: [{ type: 'text', text: reply + more }, ...pictures] }
}

// host.setupNeeded came after Kothar 0.6.2, so .kothar-ref's ExtensionHost may not have it yet, and a user's may not either.
type SetupProblem = { reason: 'missing'; message: string } | { reason: 'outdated'; name: string; message: string }
type NewerHost = ExtensionHost & { setupNeeded?(problem: SetupProblem): void }

// What the user hears of a read that went without a program. Never which link it was, nor its title.
function problemOf(needs: Needs, url: string): SetupProblem {
  const site = siteOf(parseLink(url))
  const what = `${site === 'youtube' ? 'a video' : 'a post'} on ${SITE_NAMES[site]}`
  if (needs === 'whisper') return { reason: 'missing', message: 'An agent tried to read a video without captions.' }
  if (needs === 'yt-dlp') return { reason: 'missing', message: `An agent tried to read ${what}.` }
  return { reason: 'outdated', name: 'yt-dlp', message: `An agent couldn't read ${what}.` }
}

// Tells Kothar, which decides whether to show the user. A Kothar that refuses doesn't cost the agent its answer.
function tellUser(host: NewerHost, needs: Needs | undefined, url: string) {
  if (!needs) return
  try {
    host.setupNeeded?.(problemOf(needs, url))
  } catch (error) {
    console.error("Link Reader couldn't tell Kothar what it needs:", error)
  }
}

export function createLinkReader(deps: { fetch: Fetch } = { fetch: publicFetch }): Extension {
  return {
    id: ID,
    name: 'Link Reader',
    description:
      'Gives agents one tool to read a link: web pages, video and social posts, and Facebook Marketplace, Karrot, Kijiji and eBay listings. Pages that need a sign-in are read in your Chrome via Browser.',
    docs: 'https://github.com/billwang7599/kothar-link-reader#readme',
    enabledByDefault: false,
    settings: [
      {
        key: 'transcribe',
        label: 'Transcribe videos without captions',
        description: 'Turns speech into text on this computer with Whisper.',
        hint: 'Needs Whisper and its model, about 275 MB, installed with Install below. Nothing is sent anywhere to transcribe.',
        type: 'boolean',
        default: true,
      },
      {
        key: 'useBrowser',
        label: SETTING_LABEL,
        description: 'Reads them in your own Chrome, in a background tab it closes after.',
        hint: "Only when a plain read hits a sign-in, a bot check or a page that needs JavaScript. Link Reader sees what the page shows, never your passwords or cookies.",
        type: 'boolean',
        default: true,
        requires: 'browser',
      },
    ],
    setup: createSetup(() => deps.fetch),
    settingsView: {
      render({ host }) {
        const paths = pathsOf(host.storage.dir)
        const used = sizeOf(paths.root)
        const installed = existsSync(paths.ytdlp)
        return {
          type: 'stack',
          children: [
            { type: 'text', text: paths.root, mono: true, copy: true, reveal: true },
            { type: 'text', text: used ? `Its programs take ${megabytes(used)}. Reads are kept in each space's own folder.` : "Nothing installed yet. Reads are kept in each space's own folder.", tone: 'muted' },
            {
              type: 'row',
              children: [
                ...(installed ? [{ type: 'button' as const, label: 'Update yt-dlp', action: { name: 'update' }, hint: 'Downloads its latest release, unless you have it. Sites change often and yt-dlp follows them.' }] : []),
                ...(used
                  ? [
                      {
                        type: 'button' as const,
                        label: 'Remove programs',
                        action: { name: 'remove' },
                        confirm: { text: 'Remove yt-dlp and Whisper?', body: 'Reads already saved in spaces stay. Install brings the programs back.', ok: 'Remove', danger: true },
                      },
                    ]
                  : []),
              ],
            },
          ],
        }
      },
      async onAction(action, { host }) {
        const paths = pathsOf(host.storage.dir)
        if (action.name === 'update') {
          const { version, updated } = await updateYtdlp(paths.root, deps.fetch, host.run)
          if (updated) host.notify({ title: version ? `yt-dlp is now ${version}` : 'yt-dlp was updated' })
          else host.notify({ title: `yt-dlp ${version} is already the latest` })
        }
        if (action.name === 'remove') for (const part of ['bin', 'whisper', 'cache']) rmSync(join(paths.root, part), { recursive: true, force: true })
        host.refresh()
      },
    },
    tools: [
      {
        name: TOOL,
        description: TOOL_DESCRIPTION,
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'The link to read.' },
            transcribe: { type: 'boolean', description: 'Transcribe a video that has no captions (default true). Set false to get only its details quickly.' },
            pictures: { type: 'boolean', description: "Save and show a post's pictures (default true)." },
          },
          required: ['url'],
        },
        offered: () => true,
        result: 'mcp',
        async run(input, { caller, values, host }) {
          const url = String(input.url ?? '')
          const dir = readsDir(host, caller)
          const inbox = typeof (host as NewerHost).setupNeeded === 'function'
          try {
            const post = await readLink(
              url,
              { transcribe: input.transcribe !== false, pictures: input.pictures !== false },
              {
                run: host.run,
                fetch: deps.fetch,
                paths: pathsOf(host.storage.dir),
                dir,
                transcribeOn: transcribeOn(values),
                node: await nodeFor(host),
                inbox,
                browser: {
                  on: values.useBrowser !== false,
                  connected: () => {
                    try {
                      return host.extensionEnabled('browser')
                    } catch {
                      return false
                    }
                  },
                  call: (name, toolInput) => host.callTool(caller.id, name, toolInput),
                  isPublic: isPublicSite,
                },
              },
            )
            tellUser(host, post.needs, url)
            return toolResult(post, join(dir, post.id))
          } catch (error) {
            const failure = error instanceof ReadError ? error : new ReadError('failed', (error as Error).message)
            tellUser(host, failure.needs, url)
            return { content: [{ type: 'text', text: failureText(url, failure, { inbox }) }], isError: true }
          }
        },
      },
    ],
  }
}

// A Node yt-dlp may use for YouTube's player code: the one on PATH, if any. Asked once.
let node: Promise<string | undefined> | undefined
function nodeFor(host: ExtensionHost) {
  node ??= host
    .run('node', ['-e', 'process.stdout.write(process.execPath)'], { timeoutMs: 10_000 })
    .then(({ code, stdout }) => (code === 0 && stdout.trim() ? stdout.trim() : undefined))
    .catch(() => undefined)
  return node
}

const extension: Extension = createLinkReader()
export default extension
