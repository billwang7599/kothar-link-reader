// The programs Link Reader runs, all inside its own folder (host.storage.dir): yt-dlp, and, when transcription is on,
// Whisper (whisper.cpp's whisper-cli, built on this computer from its pinned source) with its small model and Silero's
// speech detector. Nothing here downloads anything on its own: setup.ts installs, only when the user presses Install.
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export type Platform = { os: NodeJS.Platform; arch: string }

export type Paths = {
  root: string
  bin: string
  ytdlp: string
  whisper: string // whisper.cpp's whisper-cli
  model: string // the speech model
  vad: string // the speech detector, which skips silence and music so Whisper doesn't make up words there
  cache: string // yt-dlp's cache (YouTube's player code), instead of ~/.cache
  legacy: string[] // what the Python Whisper of 1.0.0 left: removed by Install and by Remove programs
}

export function pathsOf(root: string, platform: Platform = { os: process.platform, arch: process.arch }): Paths {
  const win = platform.os === 'win32'
  return {
    root,
    bin: join(root, 'bin'),
    ytdlp: join(root, 'bin', win ? 'yt-dlp.exe' : 'yt-dlp'),
    whisper: join(root, 'bin', win ? 'whisper-cli.exe' : 'whisper-cli'),
    model: join(root, 'whisper', MODEL.name),
    vad: join(root, 'whisper', VAD.name),
    cache: join(root, 'cache'),
    legacy: [
      join(root, 'bin', win ? 'uv.exe' : 'uv'),
      join(root, 'whisper', 'venv'),
      join(root, 'whisper', 'python'),
      join(root, 'whisper', 'model-small'),
      join(root, 'whisper', 'transcribe.py'),
      join(root, 'whisper', 'uv-cache'),
    ],
  }
}

// yt-dlp's own builds, one file each, from its GitHub releases.
export function ytdlpAsset({ os, arch }: Platform): string | undefined {
  if (os === 'darwin') return 'yt-dlp_macos'
  if (os === 'linux') return arch === 'arm64' ? 'yt-dlp_linux_aarch64' : arch === 'x64' ? 'yt-dlp_linux' : undefined
  if (os === 'win32') return arch === 'arm64' ? 'yt-dlp_arm64.exe' : 'yt-dlp.exe'
  return undefined
}

// Everything Whisper needs, pinned with its SHA-256, so a changed download is refused rather than run.
// whisper.cpp publishes no macOS command-line build, so Install builds whisper-cli from this release's source.
export const WHISPER_CPP = {
  version: '1.9.6',
  url: 'https://github.com/ggml-org/whisper.cpp/archive/refs/tags/v1.9.6.tar.gz',
  dir: 'whisper.cpp-1.9.6',
  sha256: '7ab15dc88022d2425ad94dcffd8abbf1b6d7018089b4e48d6b40780738e0b445',
}

// Whisper small, quantized to 8 bits (as close as whisper.cpp gets to the int8 faster-whisper ran before), at a fixed
// commit of whisper.cpp's model repo.
export const MODEL = {
  name: 'ggml-small-q8_0.bin',
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q8_0.bin',
  sha256: '49c8fb02b65e6049d5fa6c04f81f53b867b5ec9540406812c643f177317f779f',
}

export const VAD = {
  name: 'ggml-silero-v6.2.0.bin',
  url: 'https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v6.2.0.bin',
  sha256: '2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987',
}

// CMake, only when the computer has none: downloaded for the build and deleted after it.
const MAC_CMAKE = { name: 'cmake-4.5.2-macos-universal.tar.gz', bin: 'cmake-4.5.2-macos-universal/CMake.app/Contents/bin/cmake', sha256: '55d0cc30ab949dfa074a84cce5b90b45554ed035e032cd6470bc8dae09e86778' }
export const CMAKE = {
  assets: {
    'darwin-arm64': MAC_CMAKE,
    'darwin-x64': MAC_CMAKE,
    'linux-x64': { name: 'cmake-4.5.2-linux-x86_64.tar.gz', bin: 'cmake-4.5.2-linux-x86_64/bin/cmake', sha256: '0a00a79ae6bf9f829d9b88a9b1a770db7a5d6fc188cc18cdec698916ec9c257a' },
    'linux-arm64': { name: 'cmake-4.5.2-linux-aarch64.tar.gz', bin: 'cmake-4.5.2-linux-aarch64/bin/cmake', sha256: '293b43e1be5c99147cdbe5eac3b217991df9da70657f45f04bf017d809faf553' },
  } as Record<string, { name: string; bin: string; sha256: string } | undefined>,
  url: (name: string) => `https://github.com/Kitware/CMake/releases/download/v4.5.2/${name}`,
}

export const cmakeAsset = ({ os, arch }: Platform) => CMAKE.assets[`${os}-${arch}`]

// What Install downloads for Whisper, with the checksums it must match. Tests hand in their own.
export type Pin = { url: string; sha256: string }
export type Pins = { source: Pin & { dir: string }; model: Pin; vad: Pin; cmake: (platform: Platform) => (Pin & { name: string; bin: string }) | undefined }
export const PINS: Pins = {
  source: WHISPER_CPP,
  model: MODEL,
  vad: VAD,
  cmake: (platform) => {
    const asset = cmakeAsset(platform)
    return asset && { ...asset, url: CMAKE.url(asset.name) }
  },
}
export const transcribeSupported = ({ os }: Platform) => os === 'darwin' || os === 'linux'

// Where a computer usually keeps CMake and ffmpeg when they aren't on the PATH Kothar was started with.
export const PROGRAM_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/Applications/CMake.app/Contents/bin']

// Rough sizes, shown before Install. The real ones show in the progress text as each file downloads.
export const SIZES = { ytdlp: 40, source: 10, model: 265, vad: 1, cmake: 93 } // MB

export const ytdlpReady = (paths: Paths) => existsSync(paths.ytdlp)
export const whisperReady = (paths: Paths) => existsSync(paths.whisper) && existsSync(paths.model) && existsSync(paths.vad)
export const legacyWhisper = (paths: Paths) => paths.legacy.some((path) => existsSync(path))

// whisper-cli's arguments for one 16 kHz mono WAV: the language found by itself, Silero's speech detection on so silence
// and music aren't turned into made-up words ("Thanks for watching"), non-speech tokens suppressed, and the result as
// JSON in <out>.json. whisper-cli reads only local files; nothing it does reaches the network.
// The detector's threshold is 0.25, not its 0.5 default: at 0.5 it dropped speech over loud music (a crowd chanting in
// a NASA Short), while at 0.25 music-only TikToks and Shorts, silence and a steady tone still came back empty.
export const VAD_THRESHOLD = '0.25'
export function whisperArgs(paths: Paths, wav: string, out: string, threads: number): string[] {
  return ['-m', paths.model, '-f', wav, '-l', 'auto', '--vad', '-vt', VAD_THRESHOLD, '-vm', paths.vad, '-sns', '-oj', '-of', out, '-np', '-t', String(threads)]
}

// A 16 kHz mono 16-bit WAV of silence, for the check after Install: it loads the model and the speech detector.
export function silentWav(seconds: number): Buffer {
  const data = 16_000 * 2 * seconds
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(16_000, 24)
  header.writeUInt32LE(32_000, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data, 40)
  return Buffer.concat([header, Buffer.alloc(data)])
}
