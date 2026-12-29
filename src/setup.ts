// Link Reader's setup: the check, and the install the user starts with Install on its page in Settings. Everything goes
// into Link Reader's own folder, and nothing is downloaded anywhere else in the code.
import { createHash } from 'node:crypto'
import { availableParallelism } from 'node:os'
import { chmodSync, copyFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { ExtensionRun, ExtensionSetup, ExtensionValues } from '@kothar/extension-api'
import { megabytes } from './plain.ts'
import type { Fetch, FetchInit } from './public-fetch.ts'
import {
  legacyWhisper,
  pathsOf,
  PINS,
  PROGRAM_DIRS,
  silentWav,
  SIZES,
  transcribeSupported,
  WHISPER_CPP,
  whisperArgs,
  whisperReady,
  ytdlpAsset,
  type Paths,
  type Pins,
  type Platform,
} from './tools.ts'

type Report = (update: { text?: string; progress?: number }) => void

export const transcribeOn = (values: ExtensionValues) => values.transcribe !== false

// Everything Install downloads, to the nearest 5 MB: yt-dlp's builds differ by a few MB from one computer to another.
const WITH_WHISPER = Math.round((SIZES.ytdlp + SIZES.source + SIZES.model + SIZES.vad) / 5) * 5

// The few words Kothar puts after "needs", in its question and on its card in the Inbox.
export const setupSummary = (values: ExtensionValues) =>
  transcribeOn(values) ? `yt-dlp, Whisper and its speech model, about ${WITH_WHISPER} MB` : `yt-dlp, about ${SIZES.ytdlp} MB`

export function setupDescription(values: ExtensionValues): string {
  if (!transcribeOn(values)) return `For videos and posts: yt-dlp, about ${SIZES.ytdlp} MB. Web pages need nothing installed.`
  return `For videos and posts: yt-dlp, and Whisper to turn speech into text on this computer. About ${WITH_WHISPER} MB, and a minute to build, which needs a C++ compiler (on a Mac, Apple's Command Line Tools). Web pages need nothing installed.`
}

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
  const response = await fetchImpl(url)
  if (!response.ok || !response.body) throw new Error(`Couldn't download ${label}: ${url} answered ${response.status}`)
  const total = Number(response.headers.get('content-length')) || 0
  mkdirSync(dirname(file), { recursive: true })
  const part = `${file}.part`
  const out = createWriteStream(part)
  // A full disk, say. Listened for from the start: an error nobody listens for would end Kothar.
  const broken = new Promise<never>((_, reject) => out.once('error', reject))
  broken.catch(() => {})
  const hash = createHash('sha256')
  let bytes = 0
  let checked = 0
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      hash.update(chunk)
      bytes += chunk.length
      if (!out.write(chunk)) await Promise.race([broken, new Promise((resolve) => out.once('drain', resolve))])
      if (bytes - checked > 8e6) {
        checked = bytes
        await cancelPoint(run)
        const share = total ? bytes / total : 0
        report({ text: `Downloading ${label}: ${megabytes(bytes)}${total ? ` of ${megabytes(total)}` : ''}`, progress: span[0] + (span[1] - span[0]) * share })
      }
    }
    // Closed, not only written: Linux won't run a file that's still open for writing.
    const closed = new Promise((resolve) => out.once('close', resolve))
    out.end()
    await Promise.race([broken, closed])
  } catch (error) {
    out.destroy()
    rmSync(part, { force: true })
    throw error
  }
  if (total && bytes !== total) {
    rmSync(part, { force: true })
    throw new Error(`The ${label} download stopped early (${megabytes(bytes)} of ${megabytes(total)})`)
  }
  renameSync(part, file)
  report({ progress: span[1] })
  return { bytes, sha256: hash.digest('hex'), headers: response.headers }
}

// download, then keeps the file only if it matches the SHA-256 pinned in tools.ts.
async function downloadPinned(fetchImpl: Fetch, url: string, sha256: string, file: string, run: ExtensionRun, report: Report, label: string, span: [number, number]) {
  report({ text: `Downloading ${label}…`, progress: span[0] })
  const got = await download(fetchImpl, url, file, run, report, label, span)
  if (got.sha256 !== sha256) {
    rmSync(file, { force: true })
    throw new Error(`The download of ${label} doesn't match its known checksum, so it wasn't kept`)
  }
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

async function text(fetchImpl: Fetch, url: string, init?: FetchInit): Promise<string> {
  const response = await fetchImpl(url, init)
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`${url} answered ${response.status}`)
  }
  return response.text()
}

// Puts yt-dlp's latest release in place, over any copy that's there, and gives its version. The new copy is downloaded,
// checked and run in a folder of its own first, so until then, and if any of it fails or is cancelled, a copy that was
// there stays as it was and keeps working.
async function installYtdlp(paths: Paths, platform: Platform, fetchImpl: Fetch, run: ExtensionRun, report: Report, span: [number, number]): Promise<string> {
  const asset = ytdlpAsset(platform)
  if (!asset) throw new Error(`yt-dlp has no build for ${platform.os} on ${platform.arch}`)
  const base = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download'
  report({ text: 'Downloading yt-dlp…', progress: span[0] })
  const expected = checksumOf(await text(fetchImpl, `${base}/SHA2-256SUMS`), asset)
  if (!expected) throw new Error(`yt-dlp's release lists no checksum for ${asset}`)
  mkdirSync(paths.bin, { recursive: true })
  const tmp = mkdtempSync(join(paths.root, '.yt-dlp-'))
  try {
    const file = join(tmp, basename(paths.ytdlp))
    const got = await download(fetchImpl, `${base}/${asset}`, file, run, report, 'yt-dlp', span)
    if (got.sha256 !== expected) throw new Error("yt-dlp's download doesn't match its published checksum, so it wasn't installed")
    chmodSync(file, 0o755)
    const { code, stdout, stderr } = await run(file, ['--version'], { timeoutMs: 60_000 })
    if (code !== 0) throw new Error(`yt-dlp was downloaded but doesn't run: ${stderr.trim().slice(0, 300)}`)
    renameSync(file, paths.ytdlp)
    return stdout.trim()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// Runs a program, treating "not found" (a rejection or no exit code) like any failure.
async function tryRun(run: ExtensionRun, command: string, args: string[], options?: Parameters<ExtensionRun>[2]) {
  try {
    return await run(command, args, options)
  } catch (error) {
    if ((error as Error).message === 'Cancelled') throw error
    return { code: null, stdout: '', stderr: (error as Error).message }
  }
}

// A program on the PATH Kothar has, or in a usual place for it: the first one that answers --version (or args).
export async function findProgram(run: ExtensionRun, name: string, args = ['--version']): Promise<string | undefined> {
  for (const candidate of [name, ...PROGRAM_DIRS.map((dir) => join(dir, name)).filter((path) => existsSync(path))]) {
    if ((await tryRun(run, candidate, args, { timeoutMs: 30_000 })).code === 0) return candidate
  }
  return undefined
}

// A C++ compiler, which building whisper.cpp needs. On a Mac that's Apple's Command Line Tools; asking xcode-select
// first means a Mac without them doesn't pop up Apple's install dialog in the middle of Install.
async function checkCompiler(run: ExtensionRun, platform: Platform) {
  if (platform.os === 'darwin') {
    const tools = await tryRun(run, 'xcode-select', ['-p'], { timeoutMs: 30_000 })
    const clang = tools.code === 0 ? await tryRun(run, 'xcrun', ['--find', 'clang++'], { timeoutMs: 30_000 }) : tools
    if (clang.code !== 0)
      throw new Error("Building Whisper needs Apple's Command Line Tools, which aren't installed. Run `xcode-select --install` in Terminal, then press Install again")
    return
  }
  if (!(await findProgram(run, 'c++')) || !(await findProgram(run, 'make')))
    throw new Error('Building Whisper needs a C++ compiler and make (on Debian or Ubuntu, the build-essential package). Install them, then press Install again')
}

// CMake's own build of whisper.cpp: one static whisper-cli with nothing it links to outside the system, Metal on a Mac
// (its shaders built in), and no network code (no curl, no model downloader).
export function cmakeConfigure(source: string, build: string, platform: Platform): string[] {
  return [
    '-S', source, '-B', build,
    '-DCMAKE_BUILD_TYPE=Release',
    '-DBUILD_SHARED_LIBS=OFF',
    '-DWHISPER_BUILD_TESTS=OFF',
    '-DWHISPER_BUILD_SERVER=OFF',
    '-DWHISPER_SDL2=OFF',
    '-DWHISPER_CURL=OFF',
    '-DWHISPER_FFMPEG=OFF',
    '-DGGML_CCACHE=OFF',
    ...(platform.os === 'darwin' ? ['-DGGML_METAL=ON', '-DGGML_METAL_EMBED_LIBRARY=ON', '-DGGML_OPENMP=OFF'] : []),
  ]
}

// The computer's own compiler flags (from a shell profile) are left out, so they can't break the build.
const BUILD_ENV = { CFLAGS: '', CXXFLAGS: '', CPPFLAGS: '', LDFLAGS: '' }

const tail = (output: string) => output.trim().split('\n').slice(-3).join(' ').slice(-400)

async function installWhisper(paths: Paths, platform: Platform, pins: Pins, fetchImpl: Fetch, run: ExtensionRun, report: Report, span: [number, number]) {
  if (!transcribeSupported(platform)) throw new Error(`Transcription isn't available on ${platform.os} yet. Turn off Transcribe videos without captions to install the rest.`)
  const [from, to] = span
  const at = (share: number) => from + (to - from) * share
  mkdirSync(dirname(paths.model), { recursive: true })
  if (!existsSync(paths.whisper)) {
    await checkCompiler(run, platform)
    const tmp = mkdtempSync(join(paths.root, '.build-'))
    try {
      let cmake = await findProgram(run, 'cmake')
      if (!cmake) {
        const asset = pins.cmake(platform)
        if (!asset) throw new Error(`Building Whisper needs CMake, which has no build for ${platform.os} on ${platform.arch}. Install CMake, then press Install again`)
        const tarball = join(tmp, asset.name)
        await downloadPinned(fetchImpl, asset.url, asset.sha256, tarball, run, report, 'CMake (for the build only)', [at(0.02), at(0.2)])
        const untar = await run('tar', ['-xzf', tarball, '-C', tmp])
        if (untar.code !== 0) throw new Error(`Couldn't unpack CMake: ${tail(untar.stderr)}`)
        rmSync(tarball, { force: true })
        cmake = join(tmp, asset.bin)
      }
      const tarball = join(tmp, 'whisper.cpp.tar.gz')
      await downloadPinned(fetchImpl, pins.source.url, pins.source.sha256, tarball, run, report, `Whisper's source (whisper.cpp ${WHISPER_CPP.version})`, [at(0.2), at(0.22)])
      const untar = await run('tar', ['-xzf', tarball, '-C', tmp])
      if (untar.code !== 0) throw new Error(`Couldn't unpack Whisper's source: ${tail(untar.stderr)}`)
      const source = join(tmp, pins.source.dir)
      const build = join(tmp, 'build')
      report({ text: 'Building Whisper on this computer (about a minute)…', progress: at(0.23) })
      const configure = await run(cmake, cmakeConfigure(source, build, platform), { cwd: tmp, env: BUILD_ENV, timeoutMs: 10 * 60_000 })
      if (configure.code !== 0) throw new Error(`Couldn't set up Whisper's build: ${tail(configure.stderr || configure.stdout)}`)
      const jobs = String(Math.max(1, availableParallelism()))
      const onStdout = (chunk: string) => {
        const percent = [...chunk.matchAll(/\[\s*(\d+)%\]/g)].pop()?.[1]
        if (percent) report({ text: `Building Whisper on this computer: ${percent}%`, progress: at(0.23 + 0.17 * (Number(percent) / 100)) })
      }
      const built = await run(cmake, ['--build', build, '--config', 'Release', '-j', jobs, '--target', 'whisper-cli'], { cwd: tmp, env: BUILD_ENV, timeoutMs: 30 * 60_000, onStdout })
      if (built.code !== 0) throw new Error(`Whisper didn't build: ${tail(built.stderr || built.stdout)}`)
      mkdirSync(paths.bin, { recursive: true })
      const binary = `${paths.whisper}.new`
      copyFileSync(join(build, 'bin', 'whisper-cli'), binary)
      chmodSync(binary, 0o755)
      renameSync(binary, paths.whisper)
    } finally {
      // The source, the build and any CMake downloaded for it: only whisper-cli is kept.
      rmSync(tmp, { recursive: true, force: true })
    }
  }
  if (!existsSync(paths.model)) await downloadPinned(fetchImpl, pins.model.url, pins.model.sha256, paths.model, run, report, 'the speech model', [at(0.4), at(0.97)])
  if (!existsSync(paths.vad)) await downloadPinned(fetchImpl, pins.vad.url, pins.vad.sha256, paths.vad, run, report, 'the speech detector', [at(0.97), at(0.98)])
  // A second of silence through the real thing: it loads the model and the speech detector, and must hear nothing.
  report({ text: 'Checking Whisper…', progress: at(0.99) })
  const tmp = mkdtempSync(join(paths.root, '.check-'))
  try {
    writeFileSync(join(tmp, 'silence.wav'), silentWav(1))
    const check = await run(paths.whisper, whisperArgs(paths, join(tmp, 'silence.wav'), join(tmp, 'out'), 2), { timeoutMs: 120_000 })
    if (check.code !== 0 || !existsSync(join(tmp, 'out.json'))) {
      rmSync(paths.whisper, { force: true })
      throw new Error(`Whisper was built but doesn't run: ${tail(check.stderr) || `exit ${check.code}`}`)
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  // The Python Whisper earlier versions installed (about 955 MB), now replaced. Removed only once this one works.
  for (const path of paths.legacy) rmSync(path, { recursive: true, force: true })
}

export async function ytdlpVersion(run: ExtensionRun, paths: Paths): Promise<string | undefined> {
  if (!existsSync(paths.ytdlp)) return undefined
  const { code, stdout } = await run(paths.ytdlp, ['--version'], { timeoutMs: 60_000 })
  return code === 0 ? stdout.trim() : undefined
}

// summary and update are read by Kothar after 0.6.2; older ones ignore them. Named here because .kothar-ref's
// ExtensionSetup may not have them yet.
type LinkReaderSetup = ExtensionSetup & { summary: (values: ExtensionValues) => string; update: ExtensionSetup['install'] }

// All get Link Reader's folder from the context Kothar hands a setup (host.storage.dir), so nothing has to learn it first.
export function createSetup(fetchImpl: () => Fetch, platform: Platform = { os: process.platform, arch: process.arch }, pins: Pins = PINS): LinkReaderSetup {
  return {
    description: setupDescription,
    summary: setupSummary,
    async check(run, values, { host }) {
      const paths = pathsOf(host.storage.dir, platform)
      const version = await ytdlpVersion(run, paths)
      const whisper = whisperReady(paths)
      if (!version) return { ready: false, message: transcribeOn(values) ? 'yt-dlp and Whisper aren\'t installed' : 'yt-dlp isn\'t installed' }
      if (transcribeOn(values) && !whisper)
        return {
          ready: false,
          message: legacyWhisper(paths)
            ? `yt-dlp ${version} is installed. Whisper needs reinstalling: Install replaces the old 955 MB Python version with a smaller, faster one`
            : `yt-dlp ${version} is installed. Whisper isn't yet`,
        }
      return { ready: true, message: transcribeOn(values) ? `yt-dlp ${version} and Whisper (small model) are installed` : `yt-dlp ${version} is installed` }
    },
    async install(run, report, values, { host }) {
      const paths = pathsOf(host.storage.dir, platform)
      mkdirSync(paths.root, { recursive: true })
      const whisper = transcribeOn(values) && !whisperReady(paths)
      const split = whisper ? 0.08 : 1
      if (!(await ytdlpVersion(run, paths))) await installYtdlp(paths, platform, fetchImpl(), run, report, [0, split])
      if (whisper) await installWhisper(paths, platform, pins, fetchImpl(), run, report, [split, 1])
      report({ text: 'Installed', progress: 1 })
    },
    // Update on the card that says yt-dlp may be out of date. install skips a yt-dlp that's there; Whisper is pinned,
    // so it has nothing newer.
    async update(run, report, _values, { host }) {
      report({ text: 'Looking for a newer yt-dlp…', progress: 0 })
      const { updated } = await updateYtdlp(host.storage.dir, fetchImpl(), run, platform, report)
      report({ text: updated ? 'Updated' : 'yt-dlp is already the latest', progress: 1 })
    },
  }
}

export const YTDLP_LATEST = 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest'

// The latest release's version (its tag, 2026.12.12), or undefined when GitHub doesn't say, whatever the reason.
async function latestYtdlpVersion(fetchImpl: Fetch): Promise<string | undefined> {
  try {
    // GitHub's API refuses a request with no user-agent.
    const headers = { 'user-agent': 'link-reader', accept: 'application/vnd.github+json' }
    const { tag_name: tag } = JSON.parse(await text(fetchImpl, YTDLP_LATEST, { headers, signal: AbortSignal.timeout(10_000) }))
    return typeof tag === 'string' ? tag.trim() : undefined
  } catch {
    return undefined
  }
}

// Updates yt-dlp to its latest release, only when the user asks (sites change and yt-dlp follows them). Downloads
// nothing if the installed copy is that release. A copy that doesn't run, or a latest version GitHub won't tell, means
// downloading it anyway.
export async function updateYtdlp(root: string, fetchImpl: Fetch, run: ExtensionRun, platform: Platform = { os: process.platform, arch: process.arch }, report: Report = () => {}): Promise<{ version?: string; updated: boolean }> {
  const paths = pathsOf(root, platform)
  const installed = await ytdlpVersion((...call) => tryRun(run, ...call), paths)
  if (installed && installed === (await latestYtdlpVersion(fetchImpl))) return { version: installed, updated: false }
  return { version: await installYtdlp(paths, platform, fetchImpl, run, report, [0, 1]), updated: true }
}
