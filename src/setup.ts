// Link Reader's setup: the check, and the install the user starts with Install on its page in Settings. Everything goes
// into Link Reader's own folder, and nothing is downloaded anywhere else in the code.
import { createHash } from 'node:crypto'
import { chmodSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ExtensionRun, ExtensionSetup, ExtensionValues } from '@kothar/extension-api'
import {
  MODEL_FILES,
  MODEL_REPO,
  OFFLINE_ENV,
  PACKAGES,
  pathsOf,
  PYTHON_VERSION,
  SIZES,
  TRANSCRIBE_PY,
  uvAsset,
  whisperReady,
  ytdlpAsset,
  type Paths,
  type Platform,
} from './tools.ts'

type Report = (update: { text?: string; progress?: number }) => void
type Fetch = typeof fetch

export const transcribeOn = (values: ExtensionValues) => values.transcribe !== false

export function setupDescription(values: ExtensionValues): string {
  const base = `Install downloads yt-dlp (about ${SIZES.ytdlp} MB), which reads videos and posts.`
  return transcribeOn(values)
    ? `${base} With transcription on, it also downloads Whisper (about ${SIZES.whisper} MB) and its small speech model (about ${SIZES.model} MB), so videos without captions are turned into text on this computer. About ${SIZES.ytdlp + SIZES.whisper + SIZES.model} MB in all. Web pages need none of it.`
    : `${base} Web pages need nothing installed.`
}

const mb = (bytes: number) => `${Math.max(1, Math.round(bytes / 1e6))} MB`

// Downloads url to file, with its size in the progress text. Between chunks it makes a no-op run, which rejects once the
// user has pressed Cancel, so a cancelled install stops mid-download too.
export async function download(
  fetchImpl: Fetch,
  url: string,
  file: string,
  run: ExtensionRun,
  report: Report,
  label: string,
  span: [number, number],
): Promise<{ bytes: number; sha256: string; headers: Headers }> {
  const response = await fetchImpl(url, { redirect: 'follow' })
  if (!response.ok || !response.body) throw new Error(`Couldn't download ${label}: ${url} answered ${response.status}`)
  const total = Number(response.headers.get('content-length')) || 0
  mkdirSync(dirname(file), { recursive: true })
  const part = `${file}.part`
  const out = createWriteStream(part)
  const hash = createHash('sha256')
  let bytes = 0
  let checked = 0
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      hash.update(chunk)
      bytes += chunk.length
      if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve))
      if (bytes - checked > 8e6) {
        checked = bytes
        await cancelPoint(run)
        const share = total ? bytes / total : 0
        report({ text: `Downloading ${label}: ${mb(bytes)}${total ? ` of ${mb(total)}` : ''}`, progress: span[0] + (span[1] - span[0]) * share })
      }
    }
    await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())))
  } catch (error) {
    out.destroy()
    rmSync(part, { force: true })
    throw error
  }
  if (total && bytes !== total) {
    rmSync(part, { force: true })
    throw new Error(`The ${label} download stopped early (${mb(bytes)} of ${mb(total)})`)
  }
  renameSync(part, file)
  report({ progress: span[1] })
  return { bytes, sha256: hash.digest('hex'), headers: response.headers }
}

const cancelPoint = (run: ExtensionRun) => (process.platform === 'win32' ? run('cmd', ['/c', 'exit 0']) : run('sh', ['-c', 'exit 0']))

// The published checksum of one asset, from a SHA256SUMS-style file ("<hex>  <name>").
export function checksumOf(sums: string, name: string): string | undefined {
  for (const line of sums.split('\n')) {
    const [hex, file] = line.trim().split(/\s+\*?/)
    if (hex && file === name && /^[0-9a-f]{64}$/i.test(hex)) return hex.toLowerCase()
  }
  return undefined
}

async function text(fetchImpl: Fetch, url: string): Promise<string> {
  const response = await fetchImpl(url, { redirect: 'follow' })
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  return response.text()
}

async function installYtdlp(paths: Paths, platform: Platform, fetchImpl: Fetch, run: ExtensionRun, report: Report, span: [number, number]) {
  const asset = ytdlpAsset(platform)
  if (!asset) throw new Error(`yt-dlp has no build for ${platform.os} on ${platform.arch}`)
  const base = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download'
  report({ text: 'Downloading yt-dlp…', progress: span[0] })
  const expected = checksumOf(await text(fetchImpl, `${base}/SHA2-256SUMS`), asset)
  if (!expected) throw new Error(`yt-dlp's release lists no checksum for ${asset}`)
  const file = `${paths.ytdlp}.new`
  const got = await download(fetchImpl, `${base}/${asset}`, file, run, report, 'yt-dlp', span)
  if (got.sha256 !== expected) {
    rmSync(file, { force: true })
    throw new Error("yt-dlp's download doesn't match its published checksum, so it wasn't installed")
  }
  chmodSync(file, 0o755)
  renameSync(file, paths.ytdlp)
  const { code, stderr } = await run(paths.ytdlp, ['--version'], { timeoutMs: 60_000 })
  if (code !== 0) throw new Error(`yt-dlp was downloaded but doesn't run: ${stderr.trim().slice(0, 300)}`)
}

const uvEnv = (paths: Paths) => ({
  UV_PYTHON_INSTALL_DIR: paths.pythons,
  UV_CACHE_DIR: join(paths.root, 'whisper', 'uv-cache'),
  UV_NO_CONFIG: '1',
  UV_PYTHON_DOWNLOADS: 'automatic',
  UV_NO_PROGRESS: '1',
})

async function installWhisper(paths: Paths, platform: Platform, fetchImpl: Fetch, run: ExtensionRun, report: Report, span: [number, number]) {
  const asset = uvAsset(platform)
  if (!asset) throw new Error(`Transcription isn't available on ${platform.os} on ${platform.arch} yet. Turn off Transcribe videos without captions to install the rest.`)
  const [from, to] = span
  const at = (share: number) => from + (to - from) * share
  // uv, to make a Python of Link Reader's own, so nothing depends on (or changes) the computer's Python.
  if (!existsSync(paths.uv)) {
    const base = 'https://github.com/astral-sh/uv/releases/latest/download'
    const expected = (await text(fetchImpl, `${base}/${asset}.sha256`)).trim().split(/\s+/)[0]?.toLowerCase()
    const tmp = mkdtempSync(join(paths.root, '.uv-'))
    try {
      const tarball = join(tmp, asset)
      const got = await download(fetchImpl, `${base}/${asset}`, tarball, run, report, 'uv (Python installer)', [at(0), at(0.05)])
      if (got.sha256 !== expected) throw new Error("uv's download doesn't match its published checksum, so it wasn't installed")
      const untar = await run('tar', ['-xzf', tarball, '-C', tmp])
      if (untar.code !== 0) throw new Error(`Couldn't unpack uv: ${untar.stderr.trim()}`)
      mkdirSync(paths.bin, { recursive: true })
      renameSync(join(tmp, asset.replace(/\.tar\.gz$/, ''), 'uv'), paths.uv)
      chmodSync(paths.uv, 0o755)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
  const env = uvEnv(paths)
  if (!existsSync(paths.python)) {
    report({ text: `Downloading Python ${PYTHON_VERSION} for Whisper…`, progress: at(0.06) })
    rmSync(paths.venv, { recursive: true, force: true })
    const venv = await run(paths.uv, ['venv', '--no-config', '--quiet', '--managed-python', '--python', PYTHON_VERSION, paths.venv], { env, timeoutMs: 15 * 60_000 })
    if (venv.code !== 0) throw new Error(`Couldn't make Whisper's Python: ${venv.stderr.trim().slice(0, 400)}`)
  }
  report({ text: 'Downloading Whisper (about 470 MB)…', progress: at(0.12) })
  const pip = await run(paths.uv, ['pip', 'install', '--no-config', '--quiet', '--python', paths.python, ...PACKAGES], { env, timeoutMs: 30 * 60_000 })
  rmSync(env.UV_CACHE_DIR, { recursive: true, force: true })
  if (pip.code !== 0) throw new Error(`Couldn't install Whisper: ${pip.stderr.trim().slice(0, 400)}`)
  // The small model, file by file, checked against Hugging Face's own checksum where it gives one.
  mkdirSync(paths.model, { recursive: true })
  const spans: Record<string, [number, number]> = { 'model.bin': [at(0.45), at(1)] }
  for (const name of MODEL_FILES) {
    const file = join(paths.model, name)
    if (existsSync(file)) continue
    const got = await download(fetchImpl, `https://huggingface.co/${MODEL_REPO}/resolve/main/${name}`, file, run, report, name === 'model.bin' ? 'the speech model' : `the model's ${name}`, spans[name] ?? [at(0.4), at(0.45)])
    const etag = (got.headers.get('x-linked-etag') ?? '').replace(/"/g, '').toLowerCase()
    if (/^[0-9a-f]{64}$/.test(etag) && etag !== got.sha256) {
      rmSync(file, { force: true })
      throw new Error(`The model's ${name} doesn't match Hugging Face's checksum, so it wasn't kept`)
    }
  }
  writeFileSync(paths.script, TRANSCRIBE_PY)
  report({ text: 'Checking Whisper…', progress: to })
  const check = await run(paths.python, ['-c', 'import faster_whisper'], { env: OFFLINE_ENV, timeoutMs: 120_000 })
  if (check.code !== 0) throw new Error(`Whisper was installed but doesn't start: ${check.stderr.trim().slice(-400)}`)
}

export async function ytdlpVersion(run: ExtensionRun, paths: Paths): Promise<string | undefined> {
  if (!existsSync(paths.ytdlp)) return undefined
  const { code, stdout } = await run(paths.ytdlp, ['--version'], { timeoutMs: 60_000 })
  return code === 0 ? stdout.trim() : undefined
}

// Both get Link Reader's folder from the context Kothar hands a setup (host.storage.dir), so nothing has to learn it first.
export function createSetup(fetchImpl: () => Fetch, platform: Platform = { os: process.platform, arch: process.arch }): ExtensionSetup {
  return {
    description: setupDescription,
    async check(run, values, { host }) {
      const paths = pathsOf(host.storage.dir, platform)
      const version = await ytdlpVersion(run, paths)
      const whisper = whisperReady(paths)
      if (!version) return { ready: false, message: transcribeOn(values) ? 'yt-dlp and Whisper aren\'t installed' : 'yt-dlp isn\'t installed' }
      if (transcribeOn(values) && !whisper) return { ready: false, message: `yt-dlp ${version} is installed. Whisper isn't yet` }
      return { ready: true, message: transcribeOn(values) ? `yt-dlp ${version} and Whisper (small model) are installed` : `yt-dlp ${version} is installed` }
    },
    async install(run, report, values, { host }) {
      const paths = pathsOf(host.storage.dir, platform)
      mkdirSync(paths.root, { recursive: true })
      const whisper = transcribeOn(values) && !whisperReady(paths)
      const split = whisper ? 0.08 : 1
      if (!(await ytdlpVersion(run, paths))) await installYtdlp(paths, platform, fetchImpl(), run, report, [0, split])
      if (whisper) await installWhisper(paths, platform, fetchImpl(), run, report, [split, 1])
      report({ text: 'Installed', progress: 1 })
    },
  }
}

// Updates yt-dlp to its latest release, when the user asks (sites change and yt-dlp follows them).
export async function updateYtdlp(root: string, fetchImpl: Fetch, run: ExtensionRun, platform: Platform = { os: process.platform, arch: process.arch }) {
  const paths = pathsOf(root, platform)
  await installYtdlp(paths, platform, fetchImpl, run, () => {}, [0, 1])
  return ytdlpVersion(run, paths)
}
