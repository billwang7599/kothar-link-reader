import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ExtensionContext, ExtensionRun } from '@kothar/extension-api'
import { checksumOf, createSetup, setupDescription } from './setup.ts'
import { pathsOf, TRANSCRIBE_PY, ytdlpAsset } from './tools.ts'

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
  it('says what Install downloads, with sizes, before anything is downloaded', () => {
    expect(setupDescription({ transcribe: true })).toMatch(/yt-dlp \(about 40 MB\).*Whisper \(about 470 MB\).*model \(about 485 MB\).*About 995 MB in all/)
    expect(setupDescription({ transcribe: false })).toMatch(/yt-dlp \(about 40 MB\)/)
    expect(setupDescription({ transcribe: false })).not.toMatch(/Whisper/)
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

  it("finds Link Reader's folder from the context Kothar hands it, with no onStart", async () => {
    const root = mkdtempSync(join(tmpdir(), 'lr-setup-'))
    dirs.push(root)
    const { createLinkReader } = await import('./index.ts')
    const extension = createLinkReader({ fetch: fetchOf({}, []) })
    expect(extension.onStart).toBeUndefined()
    expect(await extension.setup!.check(run, { transcribe: false }, contextOf(root))).toEqual({ ready: false, message: "yt-dlp isn't installed" })
  })

  it("turns off onnxruntime's telemetry before Whisper loads it", () => {
    const off = TRANSCRIBE_PY.indexOf('os.environ["ORT_DISABLE_TELEMETRY"] = "1"')
    expect(off).toBeGreaterThan(-1)
    expect(off).toBeLessThan(TRANSCRIBE_PY.indexOf('import onnxruntime'))
    expect(TRANSCRIBE_PY.indexOf('import onnxruntime')).toBeLessThan(TRANSCRIBE_PY.indexOf('from faster_whisper'))
  })

  it('reads checksum files and names builds', () => {
    expect(checksumOf(`${'a'.repeat(64)}  yt-dlp\n${'b'.repeat(64)} *yt-dlp_macos\n`, 'yt-dlp_macos')).toBe('b'.repeat(64))
    expect(ytdlpAsset({ os: 'darwin', arch: 'arm64' })).toBe('yt-dlp_macos')
    expect(ytdlpAsset({ os: 'linux', arch: 'arm64' })).toBe('yt-dlp_linux_aarch64')
  })
})
