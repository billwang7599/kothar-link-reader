# Link Reader

A community extension for [Kothar](https://github.com/billwang7599/kothar). It gives agents one tool, `read_link`,
that reads a public link and returns what's there:

- **Web pages:** the article's text (headings, lists and paragraphs kept), title, author and date.
- **YouTube, TikTok and Instagram reels:** the caption, who posted it, the date, views, likes and comments, and a
  transcript. Captions come first, in English when there are any. A video without captions is turned into text **on
  your computer** by Whisper.
- **Instagram posts and carousels:** the caption, poster, date and counts, with each picture saved full size in the
  space's folder and shown to the agent.
- **X posts:** the text, author and date (X's public embed has no counts). Video posts are read like other videos.
- **Reddit posts:** the title, text, score and top comments, from Reddit's public JSON. Reddit blocks most readers
  that aren't signed in (a 403 block page), so expect many Reddit links to fail; when one does, Link Reader says so.

## What it needs

- **A Kothar newer than 0.5.0.** Link Reader keeps its reads with each chat (the `chatFiles` use) and its setup finds
  its own folder, and both arrive in a Kothar release after 0.5.0. Kothar 0.5.0 refuses to start it. It isn't in the
  Marketplace yet for the same reason.
- **To transcribe videos without captions:** a C++ compiler, to build whisper.cpp. On a Mac that's Apple's Command
  Line Tools (`xcode-select --install`). Transcription doesn't work on Windows yet, and Link Reader has so far only been tried on a Mac.

## What it never does

- **It never reports a failure as a result.** A block page, an "update your browser" page, a sign-in wall, a private
  post or an empty page comes back as an error saying why, and tells the agent not to guess.
- **It never signs in.** It uses no cookies, never copies your browser's logins, and runs no stealth browser. When a
  post can only be seen signed in, it says so. yt-dlp runs with `--ignore-config --no-cookies`, so even your own
  yt-dlp config can't add cookies.
- **It never downloads in the background.** yt-dlp and Whisper are installed only when you press **Install** on its
  page in Settings, which shows their sizes first (about 40 MB for yt-dlp, about 276 MB more for Whisper and its
  model, plus CMake for the build if the computer has none, deleted after). Every download is pinned and checked
  against its SHA-256. **Update yt-dlp** and **Remove programs** are there too.
- **It sends nothing anywhere except the site being read.** No service sits in between: no Jina, no Exa, no API keys.
  Transcribing runs [whisper.cpp](https://github.com/ggml-org/whisper.cpp)'s `whisper-cli`, which only reads local
  files: there's no Python, no onnxruntime and no telemetry, and it opens no network connections.
- **It keeps only what the agent needs.** A video's audio is deleted as soon as it's transcribed. Each read is kept in
  the space's own folder, `chats/<space id>/link-reader/<site>-<post id>/`: `read.md` (what the agent got, uncut),
  `read.json` and any pictures. Reading the same link again replaces it; a failed read keeps nothing.

## Settings

One switch: **Transcribe videos without captions** (on). Turning it off skips Whisper's 276 MB; videos without
captions then come back without a transcript, and the agent is told why.

## What it uses

`manifest.json` lists everything it does through Kothar's extension API:

| Use | Why |
|---|---|
| `tools` | The `read_link` tool. |
| `setup` | Installing yt-dlp, and building Whisper and downloading its model, when you press Install. |
| `settings` | The transcription switch, and the folder, disk use, Update and Remove on its page. |
| `run` | Running yt-dlp, Whisper and the audio converter (`afconvert` on a Mac, else `ffmpeg`), and `tar`, CMake and the compiler while installing. |
| `network` | Fetching the page or post being read, its pictures and captions, and the install's downloads. |
| `files` | Saving pictures and transcripts, and deleting the audio. |
| `readChats` | Finding the space a chat belongs to (`host.space`), so a subagent's reads stay with its space. |
| `chatFiles` | The space's own folder (`host.chatStorage`), where reads are kept. |

## How it works

| Site | Route |
|---|---|
| YouTube, TikTok, Instagram, X videos | `yt-dlp -J` for the details, then one caption track fetched from the site, else the audio (`-f ba`), turned into 16 kHz mono WAV and transcribed by whisper.cpp's `small` model |
| Instagram pictures | yt-dlp lists each picture's full-size address; the post's public embed page is the fallback |
| Web pages | One `fetch`, then [Readability](https://github.com/mozilla/readability) on [linkedom](https://github.com/WebReflection/linkedom), both bundled |
| Reddit | `<post>.json` from reddit.com |
| X text posts | `publish.twitter.com/oembed` |

Whisper is [whisper.cpp](https://github.com/ggml-org/whisper.cpp) 1.9.6, built from its pinned source on your
computer when you press Install (on a Mac with Metal, so it runs on the GPU). That needs a C++ compiler: on a Mac,
Apple's Command Line Tools (`xcode-select --install`); Install says so if they're missing. It uses the `small` model
(8-bit, `ggml-small-q8_0.bin`) and Silero's speech detector, which skips silence and music so Whisper doesn't make up
words like "Thanks for watching" there; a video with no speech comes back saying so. The detector's threshold is
0.25 rather than its default 0.5, which dropped speech over loud music.

The audio is turned into the 16 kHz mono WAV whisper.cpp reads by macOS's own `afconvert`, or by `ffmpeg` when
afconvert can't open it or on Linux. If neither can, the read says so.

Transcription isn't available on Windows yet.

## Developing

Node 26 or later.

```sh
npm install
npm run kothar      # Kothar's source at .kothar-ref into ./kothar, for the types and the check
npm run typecheck
npm test            # no network, no real programs
npm run build       # main.mjs
npm run check       # main.mjs and manifest.json, checked as Kothar checks them
node scripts/live.mjs [--no-whisper] [--keep] [link…]   # real installs and reads, in a temporary folder
```

To try it in Kothar: Marketplace (**⌘⇧X**) → **⋯** → **Install from folder…**, pick this folder after `npm run build`,
and turn it on.

## License

MIT
