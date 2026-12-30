import { createHash } from 'node:crypto'
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExtensionContext, ExtensionHost, ExtensionRun } from '@kothar/extension-api'
import { createLinkReader } from './index.ts'
import { createPublicFetch, type Fetch } from './public-fetch.ts'
import { checksumOf, cmakeConfigure, createSetup, download, setupDescription, setupSummary, updateYtdlp, YTDLP_LATEST } from './setup.ts'
import { MODEL, pathsOf, PINS, VAD, WHISPER_CPP, ytdlpAsset, type Pins, type Platform } from './tools.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const LINUX = { os: 'linux' as const, arch: 'x64' }
const BINARY = Buffer.from('#!/bin/sh\necho 2026.12.12\n')
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

function fetchOf(routes: Record<string, Buffer | string>, seen: string[]): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input)
    seen.push(url)
    const body = routes[url]
    if (body === undefined) return new Response('missing', { status: 404 })
    return new Response(typeof body === 'string' ? body : new Uint8Array(body), { headers: { 'content-length': String(Buffer.byteLength(body)) } })
  }) as typeof fetch
}

// What Kothar hands a setup as its last argument; the setup only reads host.storage.dir.
const contextOf = (dir: string) => ({ values: {}, host: { storage: { dir } } }) as unknown as ExtensionContext

const run: ExtensionRun = async (command, args) => (args[0] === '--version' ? { code: 0, stdout: '2026.12.12\n', stderr: '' } : { code: 0, stdout: '', stderr: '' })

describe('setup', () => {
  it('says in a few short sentences what Install downloads and needs, before anything is downloaded', () => {
    const on = setupDescription({ transcribe: true })
    for (const part of ['yt-dlp', 'Whisper', 'About 315 MB', 'Command Line Tools', 'Web pages need nothing installed']) expect(on).toContain(part)
    expect(on.length).toBeLessThan(260)
    const off = setupDescription({ transcribe: false })
    expect(off).toContain('yt-dlp, about 40 MB')
    expect(off).not.toContain('Whisper')
  })

  it("sums up what's downloaded in a few words that follow 'needs', for each setting", () => {
    expect(setupSummary({ transcribe: false })).toBe('yt-dlp, about 40 MB')
    expect(setupSummary({ transcribe: true })).toBe('yt-dlp, Whisper and its speech model, about 315 MB')
    expect(setupSummary({})).toBe(setupSummary({ transcribe: true })) // on unless turned off
    for (const transcribe of [true, false]) expect(setupSummary({ transcribe }).length).toBeLessThanOrEqual(60)
    expect(createSetup(() => fetchOf({}, [])).summary).toBe(setupSummary)
  })

  it('links to its guide', () => {
    expect(createLinkReader().docs).toMatch(/^https:\/\//)
  })

  it('checking downloads nothing and reports what is missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lr-setup-'))
    dirs.push(root)
    const seen: string[] = []
    const setup = createSetup(() => fetchOf({}, seen), LINUX)
    expect(await setup.check(run, { transcribe: true }, contextOf(root))).toEqual({ ready: false, message: "yt-dlp and Whisper aren't installed" })
    expect(await setup.check(run, { transcribe: false }, contextOf(root))).toEqual({ ready: false, message: "yt-dlp isn't installed" })
    expect(seen).toEqual([])
  })

  it("installs yt-dlp from its release, checked against the published checksum", async () => {
    const root = mkdtempSync(join(tmpdir(), 'lr-setup-'))
    dirs.push(root)
    const seen: string[] = []
    const base = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download'
    const fetchImpl = fetchOf({ [`${base}/SHA2-256SUMS`]: `${sha(BINARY)}  yt-dlp_linux\n${'0'.repeat(64)}  yt-dlp_macos\n`, [`${base}/yt-dlp_linux`]: BINARY }, seen)
    const setup = createSetup(() => fetchImpl, LINUX)
    const reports: { text?: string; progress?: number }[] = []
    await setup.install(run, (r) => reports.push(r), { transcribe: false }, contextOf(root))
    const paths = pathsOf(root, LINUX)
    expect(readFileSync(paths.ytdlp)).toEqual(BINARY)
    expect(statSync(paths.ytdlp).mode & 0o111).not.toBe(0)
    expect(seen).toEqual([`${base}/SHA2-256SUMS`, `${base}/yt-dlp_linux`])
    expect(reports.at(-1)).toEqual({ text: 'Installed', progress: 1 })
    expect(await setup.check(run, { transcribe: false }, contextOf(root))).toEqual({ ready: true, message: 'yt-dlp 2026.12.12 is installed' })
    expect(await setup.check(run, { transcribe: true }, contextOf(root))).toEqual({ ready: false, message: "yt-dlp 2026.12.12 is installed. Whisper isn't yet" })
  })

  it("refuses a download that doesn't match its checksum, and keeps nothing", async () => {
    const root = mkdtempSync(join(tmpdir(), 'lr-setup-'))
    dirs.push(root)
    const base = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download'
    const fetchImpl = fetchOf({ [`${base}/SHA2-256SUMS`]: `${'1'.repeat(64)}  yt-dlp_linux\n`, [`${base}/yt-dlp_linux`]: BINARY }, [])
    const setup = createSetup(() => fetchImpl, LINUX)
    await expect(setup.install(run, () => {}, { transcribe: false }, contextOf(root))).rejects.toThrow(/checksum/)
    expect(existsSync(pathsOf(root, LINUX).ytdlp)).toBe(false)
  })

  it('stops a download when the user cancels', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lr-setup-'))
    dirs.push(root)
    const big = Buffer.alloc(20e6, 1)
    const base = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download'
    const fetchImpl = fetchOf({ [`${base}/SHA2-256SUMS`]: `${sha(big)}  yt-dlp_linux\n`, [`${base}/yt-dlp_linux`]: big }, [])
    const cancelled: ExtensionRun = async () => Promise.reject(new Error('Cancelled'))
    const setup = createSetup(() => fetchImpl, LINUX)
    await expect(setup.install(cancelled, () => {}, { transcribe: false }, contextOf(root))).rejects.toThrow('Cancelled')
    expect(existsSync(pathsOf(root, LINUX).ytdlp)).toBe(false)
  })

  // Linux refuses to run a file that's still open for writing ("spawn ETXTBSY"). On a busy computer closing it takes a
  // moment, as it does here.
  it('has closed the download by the time it runs it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lr-setup-'))
    dirs.push(root)
    const close = fs.close
    let closing = 0
    let closed = 0
    const slow = vi.spyOn(fs, 'close').mockImplementation((fd, done) => {
      closing++
      setTimeout(() => {
        closed++
        close(fd, done)
      }, 20)
    })
    const base = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download'
    const fetchImpl = fetchOf({ [`${base}/SHA2-256SUMS`]: `${sha(BINARY)}  yt-dlp_linux\n`, [`${base}/yt-dlp_linux`]: BINARY }, [])
    let closedByThen: number | undefined
    const watching: ExtensionRun = async (command, args) => {
      if (args[0] === '--version') closedByThen ??= closed
      return run(command, args)
    }
    try {
      await createSetup(() => fetchImpl, LINUX).install(watching, () => {}, { transcribe: false }, contextOf(root))
      expect(closing).toBe(1)
      expect(closedByThen).toBe(1)
    } finally {
      slow.mockRestore()
    }
  })

  it("a download that can't be written fails with the reason, and takes nothing else down", async () => {
    const root = mkdtempSync(join(tmpdir(), 'lr-setup-'))
    dirs.push(root)
    const file = join(root, 'yt-dlp')
    symlinkSync(join(root, 'gone', 'file'), `${file}.part`)
    await expect(download(fetchOf({ 'https://a.test/x': Buffer.alloc(5e6) }, []), 'https://a.test/x', file, run, () => {}, 'yt-dlp', [0, 1])).rejects.toThrow(/ENOENT/)
    expect(readdirSync(root)).toEqual([])
  })

  it("finds Link Reader's folder from the context Kothar hands it, with no onStart", async () => {
    const root = mkdtempSync(join(tmpdir(), 'lr-setup-'))
    dirs.push(root)
    const extension = createLinkReader({ fetch: fetchOf({}, []) })
    expect(extension.onStart).toBeUndefined()
    expect(await extension.setup!.check(run, { transcribe: false }, contextOf(root))).toEqual({ ready: false, message: "yt-dlp isn't installed" })
  })

  it('reads checksum files and names builds', () => {
    expect(checksumOf(`${'a'.repeat(64)}  yt-dlp\n${'b'.repeat(64)} *yt-dlp_macos\n`, 'yt-dlp_macos')).toBe('b'.repeat(64))
    expect(ytdlpAsset({ os: 'darwin', arch: 'arm64' })).toBe('yt-dlp_macos')
    expect(ytdlpAsset({ os: 'linux', arch: 'arm64' })).toBe('yt-dlp_linux_aarch64')
  })
})

describe('Update yt-dlp', () => {
  const base = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download'
  const DOWNLOADS = [`${base}/SHA2-256SUMS`, `${base}/yt-dlp_linux`]
  const NEW = Buffer.from('#!/bin/sh\necho 2027.01.01\n')
  const release = { [DOWNLOADS[0]!]: `${sha(NEW)}  yt-dlp_linux\n`, [DOWNLOADS[1]!]: NEW }
  const latest = (tag: unknown) => ({ [YTDLP_LATEST]: JSON.stringify({ tag_name: tag }) })

  // yt-dlp 2026.12.12 installed; a copy's version is whatever its file says.
  function installed() {
    const root = mkdtempSync(join(tmpdir(), 'lr-update-'))
    dirs.push(root)
    const paths = pathsOf(root, LINUX)
    mkdirSync(paths.bin, { recursive: true })
    writeFileSync(paths.ytdlp, BINARY)
    const runs: ExtensionRun = async (command, args) =>
      args[0] === '--version' ? { code: 0, stdout: `${/echo (\S+)/.exec(readFileSync(command, 'utf8'))![1]}\n`, stderr: '' } : { code: 0, stdout: '', stderr: '' }
    return { root, paths, runs }
  }

  it('downloads nothing when the installed copy is the latest release', async () => {
    const { root, paths, runs } = installed()
    const seen: string[] = []
    expect(await updateYtdlp(root, fetchOf({ ...release, ...latest('2026.12.12') }, seen), runs, LINUX)).toEqual({ version: '2026.12.12', updated: false })
    expect(seen).toEqual([YTDLP_LATEST])
    expect(readFileSync(paths.ytdlp)).toEqual(BINARY)
  })

  it('downloads a newer release', async () => {
    const { root, paths, runs } = installed()
    const seen: string[] = []
    expect(await updateYtdlp(root, fetchOf({ ...release, ...latest('2027.01.01') }, seen), runs, LINUX)).toEqual({ version: '2027.01.01', updated: true })
    expect(seen).toEqual([YTDLP_LATEST, ...DOWNLOADS])
    expect(readFileSync(paths.ytdlp)).toEqual(NEW)
  })

  const answers: [string, () => Promise<Response>][] = [
    ['is rate-limited', async () => new Response('{"message":"API rate limit exceeded"}', { status: 403 })],
    ['fails', async () => Promise.reject(new TypeError('fetch failed'))],
    ["isn't JSON", async () => new Response('<html>')],
    ['is null', async () => new Response('null')],
    ['names no version', async () => new Response('{"tag_name":7}')],
  ]
  it.each(answers)('downloads as before when the version lookup %s', async (_, answer) => {
    const { root, paths, runs } = installed()
    const seen: string[] = []
    const downloads = fetchOf(release, seen)
    const fetchImpl: Fetch = (url) => (url === YTDLP_LATEST ? answer() : downloads(url))
    expect(await updateYtdlp(root, fetchImpl, runs, LINUX)).toEqual({ version: '2027.01.01', updated: true })
    expect(seen).toEqual(DOWNLOADS)
    expect(readFileSync(paths.ytdlp)).toEqual(NEW)
  })

  it("replaces a copy that doesn't start, without asking for the latest version", async () => {
    const { root, paths, runs } = installed()
    writeFileSync(paths.ytdlp, 'broken')
    const seen: string[] = []
    const broken: ExtensionRun = async (command, args) =>
      command === paths.ytdlp && readFileSync(command, 'utf8') === 'broken' ? Promise.reject(new Error('spawn ENOEXEC')) : runs(command, args)
    expect(await updateYtdlp(root, fetchOf(release, seen), broken, LINUX)).toEqual({ version: '2027.01.01', updated: true })
    expect(seen).toEqual(DOWNLOADS)
  })

  it("keeps the installed copy when the download doesn't match its checksum or fails", async () => {
    const { root, paths, runs } = installed()
    const tampered = { ...release, ...latest('2027.01.01'), [DOWNLOADS[1]!]: Buffer.from('tampered') }
    await expect(updateYtdlp(root, fetchOf(tampered, []), runs, LINUX)).rejects.toThrow(/checksum/)
    await expect(updateYtdlp(root, fetchOf(latest('2027.01.01'), []), runs, LINUX)).rejects.toThrow(/answered 404/)
    expect(readFileSync(paths.ytdlp)).toEqual(BINARY)
    expect(readdirSync(paths.bin)).toEqual(['yt-dlp'])
  })

  it('asks through the public-only fetch, with the user-agent GitHub requires', async () => {
    const { root, runs } = installed()
    const asked: { url: string; agent?: string }[] = []
    const fetchImpl = createPublicFetch({
      resolve: async () => [{ address: '140.82.112.5', family: 4 }],
      ask: async ({ url, headers }) => {
        asked.push({ url: url.href, agent: headers['user-agent'] })
        return new Response('{"tag_name":"2026.12.12"}')
      },
    })
    expect((await updateYtdlp(root, fetchImpl, runs, LINUX)).updated).toBe(false)
    expect(asked).toEqual([{ url: YTDLP_LATEST, agent: 'link-reader' }])
  })

  it('only the button asks GitHub, and it says when there was nothing to do', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lr-update-'))
    dirs.push(root)
    const paths = pathsOf(root)
    mkdirSync(paths.bin, { recursive: true })
    writeFileSync(paths.ytdlp, BINARY)
    const seen: string[] = []
    const notes: string[] = []
    const extension = createLinkReader({ fetch: fetchOf(latest('2026.12.12'), seen) })
    const host = { storage: { dir: root }, run, notify: ({ title }: { title: string }) => notes.push(title), refresh: () => {} } as unknown as ExtensionHost
    const context = { values: {}, host } as unknown as ExtensionContext
    await extension.setup!.check(run, { transcribe: false }, context)
    await extension.settingsView!.render(context)
    expect(seen).toEqual([])
    await extension.settingsView!.onAction!({ name: 'update' }, context)
    expect(seen).toEqual([YTDLP_LATEST])
    expect(notes).toEqual(['yt-dlp 2026.12.12 is already the latest'])
  })
})

describe("Update on yt-dlp's card in the Inbox (setup.update)", () => {
  const base = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download'
  // Over 8 MB, so the download reports its progress and can be cancelled part way.
  const NEW = Buffer.concat([Buffer.from('#!/bin/sh\necho 2027.01.01\n'), Buffer.alloc(20e6, 10)])
  const routes = { [YTDLP_LATEST]: '{"tag_name":"2027.01.01"}', [`${base}/SHA2-256SUMS`]: `${sha(NEW)}  yt-dlp_linux\n`, [`${base}/yt-dlp_linux`]: NEW }

  function installed() {
    const root = mkdtempSync(join(tmpdir(), 'lr-card-'))
    dirs.push(root)
    const paths = pathsOf(root, LINUX)
    mkdirSync(paths.bin, { recursive: true })
    writeFileSync(paths.ytdlp, BINARY)
    const version = (command: string) => /echo (\S+)/.exec(readFileSync(command, 'utf8'))![1]
    const runs: ExtensionRun = async (command, args) => (args[0] === '--version' ? { code: 0, stdout: `${version(command)}\n`, stderr: '' } : { code: 0, stdout: '', stderr: '' })
    // The old copy, whole and alone: nothing half-downloaded beside it.
    const untouched = () => {
      expect(readFileSync(paths.ytdlp)).toEqual(BINARY)
      expect(readdirSync(paths.bin)).toEqual(['yt-dlp'])
      expect(readdirSync(root)).toEqual(['bin'])
    }
    return { root, paths, runs, version, untouched }
  }
  type Report = { text?: string; progress?: number }
  const update = (root: string, fetchImpl: Fetch, run: ExtensionRun, reports: Report[] = []) => createSetup(() => fetchImpl, LINUX).update(run, (r) => reports.push(r), { transcribe: true }, contextOf(root))

  it('replaces a yt-dlp that Install would skip, and says how far it is', async () => {
    const { root, paths, runs, version } = installed()
    const reports: Report[] = []
    await update(root, fetchOf(routes, []), runs, reports)
    expect(version(paths.ytdlp)).toBe('2027.01.01')
    expect(statSync(paths.ytdlp).mode & 0o111).not.toBe(0)
    expect(readdirSync(root)).toEqual(['bin'])
    expect(reports[0]!.text).toMatch(/newer yt-dlp/)
    expect(reports.map((r) => r.text).filter(Boolean)).toEqual(expect.arrayContaining([expect.stringMatching(/^Downloading yt-dlp: \d+ MB of 20 MB$/)]))
    const progress = reports.flatMap((r) => r.progress ?? [])
    expect(progress).toEqual([...progress].sort((a, b) => a - b))
    expect(progress.at(-1)).toBe(1)
  })

  it('with the latest already there, it downloads nothing and just ends', async () => {
    const { root, runs, untouched } = installed()
    const seen: string[] = []
    await update(root, fetchOf({ ...routes, [YTDLP_LATEST]: '{"tag_name":"2026.12.12"}' }, seen), runs)
    expect(seen).toEqual([YTDLP_LATEST])
    untouched()
  })

  it('the old copy is what agents run until the new one is whole and has run', async () => {
    const { root, paths, runs, version } = installed()
    const during: (string | undefined)[] = []
    await update(root, fetchOf(routes, []), async (command, args) => {
      during.push(version(paths.ytdlp))
      return runs(command, args)
    })
    expect(during.length).toBeGreaterThan(2)
    expect(new Set(during)).toEqual(new Set(['2026.12.12']))
  })

  it.each([
    ['cancelled part way through the download', (command: string) => command === 'sh'],
    ['cancelled while the new copy is tried', (command: string, old: string) => command !== 'sh' && command !== old],
  ])('%s, the old copy stays', async (_, cancelledAt) => {
    const { root, paths, runs, untouched } = installed()
    let cancelled = false
    const run: ExtensionRun = async (command, args) => {
      cancelled ||= cancelledAt(command, paths.ytdlp)
      return cancelled ? Promise.reject(new Error('Cancelled')) : runs(command, args)
    }
    await expect(update(root, fetchOf(routes, []), run)).rejects.toThrow('Cancelled')
    untouched()
  })

  it.each([
    ["doesn't match its checksum", { ...routes, [`${base}/yt-dlp_linux`]: Buffer.from('tampered') }, /checksum/],
    ["isn't there", { [YTDLP_LATEST]: routes[YTDLP_LATEST]!, [`${base}/SHA2-256SUMS`]: routes[`${base}/SHA2-256SUMS`]! }, /answered 404/],
  ])('when the download %s, the old copy stays', async (_, given, why) => {
    const { root, runs, untouched } = installed()
    await expect(update(root, fetchOf(given, []), runs)).rejects.toThrow(why)
    untouched()
  })

  it('when the connection drops part way, the old copy stays', async () => {
    const { root, runs, untouched } = installed()
    const whole = fetchOf(routes, [])
    const dropping: Fetch = async (url) => {
      if (!String(url).endsWith('/yt-dlp_linux')) return whole(url)
      let sent = false
      const body = new ReadableStream({
        pull(stream) {
          if (sent) return stream.error(new TypeError('terminated'))
          sent = true
          stream.enqueue(new Uint8Array(NEW.subarray(0, 9e6)))
        },
      })
      return new Response(body, { headers: { 'content-length': String(NEW.length) } })
    }
    await expect(update(root, dropping, runs)).rejects.toThrow('terminated')
    untouched()
  })

  it("when the new copy doesn't run on this computer, the old copy stays", async () => {
    const { root, paths, runs, untouched } = installed()
    const run: ExtensionRun = async (command, args) => (command !== paths.ytdlp && args[0] === '--version' ? { code: 1, stdout: '', stderr: 'needs a newer system' } : runs(command, args))
    await expect(update(root, fetchOf(routes, []), run)).rejects.toThrow(/doesn't run: needs a newer system/)
    untouched()
  })
})

describe('Whisper install', () => {
  const MAC: Platform = { os: 'darwin', arch: 'arm64' }
  const SOURCE = Buffer.from('whisper.cpp source')
  const MODEL_BIN = Buffer.from('model weights')
  const VAD_BIN = Buffer.from('silero')
  const CMAKE_TGZ = Buffer.from('cmake')
  const pins: Pins = {
    source: { url: 'https://src.test/whisper.tgz', sha256: sha(SOURCE), dir: 'whisper.cpp-x' },
    model: { url: 'https://hf.test/model.bin', sha256: sha(MODEL_BIN) },
    vad: { url: 'https://hf.test/vad.bin', sha256: sha(VAD_BIN) },
    cmake: () => ({ url: 'https://cmake.test/cmake.tgz', sha256: sha(CMAKE_TGZ), name: 'cmake.tgz', bin: 'cmake-x/bin/cmake' }),
  }
  const routes = { 'https://src.test/whisper.tgz': SOURCE, 'https://hf.test/model.bin': MODEL_BIN, 'https://hf.test/vad.bin': VAD_BIN, 'https://cmake.test/cmake.tgz': CMAKE_TGZ }

  // A Mac with yt-dlp already installed and an old Python Whisper left from 1.0.0.
  function oldInstall() {
    const root = mkdtempSync(join(tmpdir(), 'lr-whisper-'))
    dirs.push(root)
    const paths = pathsOf(root, MAC)
    mkdirSync(paths.bin, { recursive: true })
    writeFileSync(paths.ytdlp, '')
    writeFileSync(join(paths.bin, 'uv'), '')
    mkdirSync(join(root, 'whisper', 'venv', 'bin'), { recursive: true })
    writeFileSync(join(root, 'whisper', 'venv', 'bin', 'python'), '')
    mkdirSync(join(root, 'whisper', 'model-small'), { recursive: true })
    writeFileSync(join(root, 'whisper', 'transcribe.py'), '')
    return { root, paths }
  }

  type Call = { command: string; args: string[]; cwd?: string; env?: Record<string, string> }
  // The computer: Command Line Tools there, cmake on the PATH or not, a build that leaves whisper-cli, and a whisper-cli
  // that writes its JSON.
  function computer(paths: ReturnType<typeof pathsOf>, calls: Call[], options: { cmake?: boolean; tools?: boolean; whisperWorks?: boolean } = {}): ExtensionRun {
    return async (command, args, opts) => {
      calls.push({ command, args, cwd: opts?.cwd, env: opts?.env })
      const ok = { code: 0, stdout: '', stderr: '' }
      if (args[0] === '--version' && command === paths.ytdlp) return { ...ok, stdout: '2026.12.12\n' }
      if (command === 'sh') return ok
      if (command === 'xcode-select' || command === 'xcrun') return options.tools === false ? { code: 2, stdout: '', stderr: 'no developer tools' } : ok
      if (command === 'cmake' && args[0] === '--version') return options.cmake === false ? Promise.reject(new Error('spawn cmake ENOENT')) : ok
      if (command.endsWith('cmake') && args[0] === '--version') return { code: 1, stdout: '', stderr: '' }
      if (command === 'tar') return ok
      if (command.endsWith('cmake') && args[0] === '--build') {
        opts?.onStdout?.('[ 50%] Building C object\n[100%] Linking CXX executable ../../bin/whisper-cli\n')
        mkdirSync(join(args[1]!, 'bin'), { recursive: true })
        writeFileSync(join(args[1]!, 'bin', 'whisper-cli'), 'binary')
        return ok
      }
      if (command.endsWith('cmake')) return ok
      if (command === paths.whisper) {
        if (options.whisperWorks === false) return { code: 1, stdout: '', stderr: 'ggml_metal_init: error\nerror: failed to initialize whisper context' }
        writeFileSync(`${args[args.indexOf('-of') + 1]}.json`, JSON.stringify({ result: { language: 'en' }, transcription: [] }))
        return ok
      }
      return { code: 127, stdout: '', stderr: `${command}: not found` }
    }
  }

  it('builds whisper-cli from the pinned source with the computer\'s CMake, downloads the model and speech detector, checks it, then removes the old Python Whisper', async () => {
    const { root, paths } = oldInstall()
    const seen: string[] = []
    const calls: Call[] = []
    const reports: { text?: string; progress?: number }[] = []
    const setup = createSetup(() => fetchOf(routes, seen), MAC, pins)
    expect(await setup.check(computer(paths, []), { transcribe: true }, contextOf(root))).toEqual({
      ready: false,
      message: 'yt-dlp 2026.12.12 is installed. Whisper needs reinstalling: Install replaces the old 955 MB Python version with a smaller, faster one',
    })
    await setup.install(computer(paths, calls), (r) => reports.push(r), { transcribe: true }, contextOf(root))
    expect(seen).toEqual(['https://src.test/whisper.tgz', 'https://hf.test/model.bin', 'https://hf.test/vad.bin'])
    expect(readFileSync(paths.whisper, 'utf8')).toBe('binary')
    expect(statSync(paths.whisper).mode & 0o111).not.toBe(0)
    expect(readFileSync(paths.model)).toEqual(MODEL_BIN)
    expect(readFileSync(paths.vad)).toEqual(VAD_BIN)
    // The old Python Whisper is gone; the source and the build are too: only whisper-cli is kept.
    for (const old of paths.legacy) expect(existsSync(old)).toBe(false)
    expect(readdirSync(root).sort()).toEqual(['bin', 'whisper'])
    expect(readdirSync(paths.bin).sort()).toEqual(['whisper-cli', 'yt-dlp'])
    // Built with the build flags kept out, and only whisper-cli; then checked on a second of silence.
    const build = calls.find((c) => c.args[0] === '--build')!
    expect(build.command).toBe('cmake')
    expect(build.args).toEqual(expect.arrayContaining(['--target', 'whisper-cli']))
    expect(build.env).toMatchObject({ LDFLAGS: '', CXXFLAGS: '' })
    expect(calls.find((c) => c.command === paths.whisper)!.args).toEqual(expect.arrayContaining(['--vad', '-vm', paths.vad, '-m', paths.model]))
    expect(reports.map((r) => r.text)).toContain('Building Whisper on this computer: 100%')
    expect(reports.at(-1)).toEqual({ text: 'Installed', progress: 1 })
    expect(await setup.check(computer(paths, []), { transcribe: true }, contextOf(root))).toEqual({ ready: true, message: 'yt-dlp 2026.12.12 and Whisper (small model) are installed' })
  })

  it('downloads CMake for the build when the computer has none, and deletes it after', async () => {
    const { root, paths } = oldInstall()
    const seen: string[] = []
    const calls: Call[] = []
    await createSetup(() => fetchOf(routes, seen), MAC, pins).install(computer(paths, calls, { cmake: false }), () => {}, { transcribe: true }, contextOf(root))
    expect(seen).toEqual(['https://cmake.test/cmake.tgz', 'https://src.test/whisper.tgz', 'https://hf.test/model.bin', 'https://hf.test/vad.bin'])
    const build = calls.find((c) => c.args[0] === '--build')!
    expect(build.command).toMatch(/\.build-[^/]+\/cmake-x\/bin\/cmake$/)
    expect(readdirSync(root).sort()).toEqual(['bin', 'whisper'])
  })

  it("without Apple's Command Line Tools, it says how to get them and downloads nothing", async () => {
    const { root, paths } = oldInstall()
    const seen: string[] = []
    const install = createSetup(() => fetchOf(routes, seen), MAC, pins).install(computer(paths, [], { tools: false }), () => {}, { transcribe: true }, contextOf(root))
    await expect(install).rejects.toThrow("Building Whisper needs Apple's Command Line Tools, which aren't installed. Run `xcode-select --install` in Terminal, then press Install again")
    expect(seen).toEqual([])
    expect(existsSync(join(root, 'whisper', 'venv'))).toBe(true) // the old Whisper stays until the new one works
  })

  it("refuses a model that doesn't match its pinned checksum, keeps nothing of it, and leaves the old Whisper", async () => {
    const { root, paths } = oldInstall()
    const bad = { ...routes, 'https://hf.test/model.bin': Buffer.from('tampered') }
    const install = createSetup(() => fetchOf(bad, []), MAC, pins).install(computer(paths, []), () => {}, { transcribe: true }, contextOf(root))
    await expect(install).rejects.toThrow("The download of the speech model doesn't match its known checksum, so it wasn't kept")
    expect(existsSync(paths.model)).toBe(false)
    expect(existsSync(`${paths.model}.part`)).toBe(false)
    expect(existsSync(join(root, 'whisper', 'venv'))).toBe(true)
  })

  it("a whisper-cli that builds but doesn't run is removed, with the reason", async () => {
    const { root, paths } = oldInstall()
    const install = createSetup(() => fetchOf(routes, []), MAC, pins).install(computer(paths, [], { whisperWorks: false }), () => {}, { transcribe: true }, contextOf(root))
    await expect(install).rejects.toThrow(/Whisper was built but doesn't run: .*failed to initialize whisper context/)
    expect(existsSync(paths.whisper)).toBe(false)
    expect(readdirSync(root).sort()).toEqual(['bin', 'whisper'])
  })

  it('on Windows, transcription says it isn\'t available yet', async () => {
    const { root } = oldInstall()
    const win: Platform = { os: 'win32', arch: 'x64' }
    const paths = pathsOf(root, win)
    writeFileSync(paths.ytdlp, '')
    const seen: string[] = []
    const install = createSetup(() => fetchOf(routes, seen), win, pins).install(computer(paths, []), () => {}, { transcribe: true }, contextOf(root))
    await expect(install).rejects.toThrow(/Transcription isn't available on win32 yet/)
    expect(seen).toEqual([])
  })

  it('builds Metal in on a Mac and leaves out every network part of whisper.cpp', () => {
    const mac = cmakeConfigure('/s', '/b', MAC)
    expect(mac).toEqual(expect.arrayContaining(['-DGGML_METAL=ON', '-DGGML_METAL_EMBED_LIBRARY=ON', '-DWHISPER_CURL=OFF', '-DBUILD_SHARED_LIBS=OFF']))
    expect(cmakeConfigure('/s', '/b', { os: 'linux', arch: 'x64' })).not.toContain('-DGGML_METAL=ON')
  })

  it('pins every download to an exact release and checksum', () => {
    expect(PINS.source).toBe(WHISPER_CPP)
    expect(WHISPER_CPP.url).toMatch(/\/tags\/v\d+\.\d+\.\d+\.tar\.gz$/)
    for (const pin of [WHISPER_CPP, MODEL, VAD, PINS.cmake(MAC)!, PINS.cmake({ os: 'linux', arch: 'x64' })!]) expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(MODEL.url).toMatch(/\/resolve\/[0-9a-f]{40}\//)
    expect(VAD.url).toMatch(/\/resolve\/[0-9a-f]{40}\//)
  })
})
