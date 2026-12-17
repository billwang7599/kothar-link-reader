// A live run against real public posts, for checking by hand (never in CI): installs into a temporary folder, reads
// each link given (or a default set), prints what an agent would get, and deletes everything at the end unless
// --keep. It signs in nowhere and uses no cookies, like the extension.
//
//   npm run build && node scripts/live.mjs [--no-whisper] [--keep] [link…]
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
const keep = args.includes('--keep')
const whisper = !args.includes('--no-whisper')
const links = args.filter((a) => !a.startsWith('--'))
const DEFAULT = [
  'https://www.youtube.com/watch?v=jNQXAC9IVRw', // captions
  'https://www.instagram.com/reel/Dg_YEJhhDl-/', // no captions: Whisper
  'https://www.instagram.com/p/DgYNfWAIOp2/', // a carousel of pictures
  'https://en.wikipedia.org/wiki/Tide_gauge', // a web page
  'https://www.reddit.com/r/programming/comments/1h0abcd/x/', // Reddit, usually blocked without a sign-in
  'https://www.linkedin.com/feed/', // a sign-in wall
]

const run = (command, argv, options = {}) =>
  new Promise((resolve) => {
    execFile(command, argv, { cwd: options.cwd ?? '/', env: { ...process.env, ...options.env }, timeout: options.timeoutMs, maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) =>
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : null) : 0, stdout: String(stdout), stderr: String(stderr) }),
    )
  })

// LR_ROOT reuses one folder across runs (and keeps it), so the install happens once.
const root = process.env.LR_ROOT ?? mkdtempSync(join(tmpdir(), 'link-reader-live-'))
const ext = (await import(pathToFileURL(join(process.cwd(), 'main.mjs')).href)).default
const values = { transcribe: whisper }
const storage = { dir: join(root, 'extensions', 'link-reader') }
const host = {
  storage,
  space: () => ({ id: 'space1' }),
  chatStorage: (id) => ({ dir: join(root, 'chats', id) }),
  run,
  notify: (n) => console.log('notify', n),
  refresh: () => {},
}
const context = { values, host }
try {
  console.log('setup:', ext.setup.description(values))
  console.log('check:', await ext.setup.check(run, values, context))
  const t0 = Date.now()
  let last = ''
  if (!(await ext.setup.check(run, values, context)).ready) await ext.setup.install(run, (r) => {
    const line = `${r.text ?? ''} ${r.progress !== undefined ? Math.round(r.progress * 100) + '%' : ''}`
    if (r.text && r.text.replace(/\d+/g, '') !== last) console.log('  install:', line)
    last = (r.text ?? '').replace(/\d+/g, '')
  }, values, context)
  console.log(`installed in ${Math.round((Date.now() - t0) / 1000)} s; check:`, await ext.setup.check(run, values, context))
  const tool = ext.tools[0]
  for (const url of links.length ? links : DEFAULT) {
    const start = Date.now()
    const result = await tool.run({ url }, { caller: { id: 'space1', name: 'Space', engine: 'fake' }, values, host })
    const images = result.content.filter((c) => c.type === 'image')
    console.log(`\n===== ${url}  (${Math.round((Date.now() - start) / 1000)} s)${result.isError ? '  ERROR' : ''}${images.length ? `  ${images.length} picture(s) inline` : ''}`)
    const text = result.content[0].text
    console.log(text.length > 2500 ? `${text.slice(0, 2500)}\n[… ${text.length} chars]` : text)
  }
} finally {
  if (keep || process.env.LR_ROOT) console.log(`\nkept in ${root}`)
  else rmSync(root, { recursive: true, force: true })
}
