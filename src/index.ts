// Link Reader: one tool, read_link, for public web pages and YouTube, Instagram, TikTok, X and Reddit posts.
//
// What it uses, and why (manifest.json's "uses"):
// - tools: the read_link tool.
// - settings: one switch, Transcribe videos without captions, and the page in Settings showing where its programs are.
// - setup: installs yt-dlp, and Whisper with its model when transcription is on, only when the user presses Install.
// - run: runs yt-dlp and Whisper (and tar, to unpack uv during the install).
// - network: fetches the page or post being read, its pictures and captions, and the install's downloads. Nothing
//   else: no services in between, no background calls.
// - files: saves pictures and transcripts (binary files host.storage can't write), and deletes the audio after.
// - readChats: host.space, to find the space a chat belongs to.
// - events: onStart, only to learn Link Reader's own folder before its setup is checked (a setup isn't handed the host).
// - memory: host.chatStorage, the space's own folder, where reads are kept (Kothar puts chatStorage under "memory").
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChatSummary, Extension, ExtensionHost, McpToolResult } from '@kothar/extension-api'
import { formatPost } from './format.ts'
import { failureText, ReadError } from './honest.ts'
import { readLink, sizeOf, type Deps, type Post } from './reader.ts'
import { createSetup, transcribeOn, updateYtdlp } from './setup.ts'
import { pathsOf } from './tools.ts'

export const ID = 'link-reader'
export const TOOL = 'read_link'
export const INLINE_PICTURES = 6

export const TOOL_DESCRIPTION =
  "Reads a public link and returns what's there: a web page's text, or a YouTube, Instagram, TikTok, X or Reddit post's caption, poster, date, counts and transcript (captions, or speech turned into text on this computer when a video has none). A picture post's pictures are saved in the space's folder and shown to you. It never signs in: when a link is blocked, needs a sign-in, is private or needs a real browser, it fails and says why. Don't guess the content then. Reading a long video can take a few minutes."

// Where a chat's reads are kept: its space's folder (a subagent's reads stay after it reports), else its own.
function readsDir(host: ExtensionHost, caller: ChatSummary): string {
  const space = host.space(caller.id)?.id ?? caller.id
  return join(host.chatStorage(space).dir, ID)
}

const MIME: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }

export function toolResult(post: Post, dir: string): McpToolResult {
  const { full, reply } = formatPost(post, dir)
  writeFileSync(join(dir, 'read.md'), `${full}\n`)
  writeFileSync(join(dir, 'read.json'), `${JSON.stringify(post, null, 2)}\n`)
  const pictures = post.pictures.slice(0, INLINE_PICTURES).flatMap((file) => {
    const mimeType = MIME[file.split('.').pop()!.toLowerCase()]
    return mimeType ? [{ type: 'image', data: readFileSync(file).toString('base64'), mimeType }] : []
  })
  const more = post.pictures.length > INLINE_PICTURES ? `\n\nThe first ${INLINE_PICTURES} pictures are shown below; open the rest from their paths.` : ''
  return { content: [{ type: 'text', text: reply + more }, ...pictures] }
}

export function createLinkReader(deps: { fetch: Deps['fetch'] } = { fetch: (...a) => fetch(...a) }): Extension {
  let storageDir = ''
  const root = () => storageDir
  return {
    id: ID,
    name: 'Link Reader',
    description:
      'Gives agents one tool to read a public link: web pages, and YouTube, Instagram, TikTok, X and Reddit posts, with captions, pictures and transcripts made on your computer.',
    enabledByDefault: false,
    settings: [
      {
        key: 'transcribe',
        label: 'Transcribe videos without captions',
        description: 'Turns speech into text on this computer with Whisper.',
        hint: 'Needs Whisper and its model, about 955 MB, installed with Install below. Nothing is sent anywhere to transcribe.',
        type: 'boolean',
        default: true,
      },
    ],
    setup: createSetup(root, () => deps.fetch),
    // Only to learn Link Reader's folder before Settings checks its setup: a setup isn't handed the host.
    onStart({ host }) {
      storageDir = host.storage.dir
    },
    settingsView: {
      render({ host }) {
        storageDir = host.storage.dir
        const paths = pathsOf(host.storage.dir)
        const used = sizeOf(paths.root)
        const installed = existsSync(paths.ytdlp)
        return {
          type: 'stack',
          children: [
            { type: 'text', text: paths.root, mono: true, copy: true, reveal: true },
            { type: 'text', text: used ? `Its programs take ${Math.round(used / 1e6)} MB. Reads are kept in each space's own folder.` : "Nothing installed yet. Reads are kept in each space's own folder.", tone: 'muted' },
            {
              type: 'row',
              children: [
                ...(installed ? [{ type: 'button' as const, label: 'Update yt-dlp', action: { name: 'update' }, hint: 'Downloads its latest release. Sites change often and yt-dlp follows them.' }] : []),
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
        storageDir = host.storage.dir
        const paths = pathsOf(host.storage.dir)
        if (action.name === 'update') {
          const version = await updateYtdlp(paths.root, deps.fetch, host.run)
          host.notify({ title: version ? `yt-dlp is now ${version}` : 'yt-dlp was updated' })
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
          storageDir = host.storage.dir
          const url = String(input.url ?? '')
          const dir = readsDir(host, caller)
          try {
            const post = await readLink(
              url,
              { transcribe: input.transcribe !== false, pictures: input.pictures !== false },
              { run: host.run, fetch: deps.fetch, paths: pathsOf(host.storage.dir), dir, transcribeOn: transcribeOn(values), node: await nodeFor(host) },
            )
            return toolResult(post, join(dir, post.id))
          } catch (error) {
            const failure = error instanceof ReadError ? error : new ReadError('failed', (error as Error).message)
            return { content: [{ type: 'text', text: failureText(url, failure) }], isError: true }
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
