// The programs Link Reader runs, all inside its own folder (host.storage.dir): yt-dlp, and, when transcription is on,
// Whisper (faster-whisper in a Python of its own, made with uv) with its small model. Nothing here downloads anything
// on its own: setup.ts installs, only when the user presses Install.
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export type Platform = { os: NodeJS.Platform; arch: string }

export type Paths = {
  root: string
  bin: string
  ytdlp: string
  uv: string
  python: string // the venv's Python
  venv: string
  pythons: string // where uv keeps the Python it downloads
  model: string
  script: string
  cache: string // yt-dlp's cache (YouTube's player code), instead of ~/.cache
}

export function pathsOf(root: string, platform: Platform = { os: process.platform, arch: process.arch }): Paths {
  const win = platform.os === 'win32'
  const venv = join(root, 'whisper', 'venv')
  return {
    root,
    bin: join(root, 'bin'),
    ytdlp: join(root, 'bin', win ? 'yt-dlp.exe' : 'yt-dlp'),
    uv: join(root, 'bin', win ? 'uv.exe' : 'uv'),
    venv,
    python: win ? join(venv, 'Scripts', 'python.exe') : join(venv, 'bin', 'python'),
    pythons: join(root, 'whisper', 'python'),
    model: join(root, 'whisper', 'model-small'),
    script: join(root, 'whisper', 'transcribe.py'),
    cache: join(root, 'cache'),
  }
}

// yt-dlp's own builds, one file each, from its GitHub releases.
export function ytdlpAsset({ os, arch }: Platform): string | undefined {
  if (os === 'darwin') return 'yt-dlp_macos'
  if (os === 'linux') return arch === 'arm64' ? 'yt-dlp_linux_aarch64' : arch === 'x64' ? 'yt-dlp_linux' : undefined
  if (os === 'win32') return arch === 'arm64' ? 'yt-dlp_arm64.exe' : 'yt-dlp.exe'
  return undefined
}

export function uvAsset({ os, arch }: Platform): string | undefined {
  const cpu = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : undefined
  if (!cpu) return undefined
  if (os === 'darwin') return `uv-${cpu}-apple-darwin.tar.gz`
  if (os === 'linux') return `uv-${cpu}-unknown-linux-gnu.tar.gz`
  return undefined
}

// The model's files on Hugging Face, and the Python packages, pinned: av 16 broke faster-whisper 1.2.1's decoding.
export const MODEL_REPO = 'Systran/faster-whisper-small'
export const MODEL_FILES = ['config.json', 'tokenizer.json', 'vocabulary.txt', 'model.bin']
export const PACKAGES = ['faster-whisper==1.2.1', 'av>=11,<16']
export const PYTHON_VERSION = '3.12'

// Rough sizes, shown before Install. The real ones show in the progress text as each file downloads.
export const SIZES = { ytdlp: 40, whisper: 470, model: 485 } // MB on disk

export const ytdlpReady = (paths: Paths) => existsSync(paths.ytdlp)
export const whisperReady = (paths: Paths) => existsSync(paths.python) && existsSync(join(paths.model, 'model.bin')) && existsSync(paths.script)

// Run by the venv's Python on one audio file. Hugging Face is switched off: the model is already on disk, and nothing
// may reach the network while transcribing.
export const TRANSCRIBE_PY = `# Link Reader: transcribes one audio file with faster-whisper, on this computer only.
# onnxruntime (Whisper's speech detection) sends usage data to Microsoft on macOS unless this is set before it loads.
import os
os.environ["ORT_DISABLE_TELEMETRY"] = "1"
import json, sys
import onnxruntime
onnxruntime.disable_telemetry_events()
from faster_whisper import WhisperModel

audio, model_dir = sys.argv[1], sys.argv[2]
model = WhisperModel(model_dir, device="cpu", compute_type="int8")
segments, info = model.transcribe(audio, vad_filter=True)
text = " ".join(s.text.strip() for s in segments)
print(json.dumps({"language": info.language, "duration": info.duration, "text": text}))
`

// ORT_DISABLE_TELEMETRY: onnxruntime 1.30 and later (faster-whisper's speech detection) otherwise opens a connection to
// Microsoft's telemetry service (mobile.events.data.microsoft.com) during a transcription. Seen on macOS arm64.
export const OFFLINE_ENV = { HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1', ORT_DISABLE_TELEMETRY: '1' }
