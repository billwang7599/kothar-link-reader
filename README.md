# Link Reader

A community extension for [Kothar](https://github.com/billwang7599/kothar). It gives agents one tool, `read_link`,
that reads a link and returns what's there:

- **Web pages:** the article's text (headings, lists and paragraphs kept), title, author and date.
- **YouTube, TikTok and Instagram reels:** the caption, who posted it, the date, views, likes and comments, and a
  transcript. Captions come first, in English when there are any. A video without captions is turned into text **on
  your computer** by Whisper.
- **Instagram posts and carousels:** the caption, poster, date and counts, with each picture saved full size in the
  space's folder and shown to the agent.
- **X posts:** the text, author and date (X's public embed has no counts). Video posts are read like other videos.
- **Reddit posts:** the title, text, score and top comments, from Reddit's public JSON. Reddit blocks most readers
  that aren't signed in (a 403 block page); with Browser connected, those are read in your Chrome instead.
- **Marketplace listings** on Facebook Marketplace, Karrot (karrotmarket.com and daangn.com), Kijiji and eBay: a
  listing's title, price, condition, location, seller, date posted, description and photo addresses; a search or
  category page's listings with the same details (up to 50). Photos are given as addresses, not downloaded.

### Pages that need a sign-in

Some pages only show to someone signed in, or block automated readers. Link Reader reads every link with a plain
fetch first. When that hits a sign-in page, a bot check, or a page that needs JavaScript, and **Kothar's Browser** is
connected (Settings → Browser), it reads the same link in **your own Chrome**, where you're already signed in:

- in a background tab of its own, through Browser's own tools, as the chat's agent would use them. Chrome never comes
  forward, and the tab is closed when the read is done; the chat's own tab is given back to it;
- it reads what the page shows you. It never sees your passwords or cookies, never signs in for you, and never posts;
- each step is listed in the chat's Activity, and Browser asks you first if its settings say so.

If Browser isn't connected, or the setting below is off, the read fails and says so: "connect it in Settings →
Browser". If your Chrome isn't signed in to the site either, it says to sign in there and try again.

### What works on each marketplace

Tried from a Mac on 22 December 2026, with a plain fetch (no sign-in):

| Site | Plain fetch | Through Browser |
|---|---|---|
| Kijiji | Listings and search pages read in full, from the page's own data (seller included). | Not needed. |
| Karrot, outside Korea (karrotmarket.com) | Listings and search pages read in full. | Not needed. |
| Karrot in Korea (daangn.com) | Blocked: an AWS bot check answers instead of the page. | Read in your Chrome; daangn's pages have the same shape as karrotmarket.com's. |
| eBay | Blocked: every page, the home page included, answers 403. | Read in your Chrome: a search page's cards, and a listing's details. A listing's description is on a page of its own; through Browser, Link Reader gives its address. |
| Facebook Marketplace | Listings (every photo) and search pages (the first 15 or so) read from the page's own data, when the fetch says it's a link typed or pasted in, as a browser does; Facebook answers 400 otherwise. | Only when the plain read fails: read in your Chrome, signed in, from the same data, else from the listing links it shows. |

The Browser column hasn't been tried on the live sites yet, only on saved pages in the tests. Sites change their pages
often; when one does, a read may come back with fewer details, or fail and say so.

For eBay searches, eBay's official [Browse API](https://developer.ebay.com/api-docs/buy/browse/overview.html) is the
most reliable route, but it needs a developer key. Link Reader doesn't use it.

## What it needs

- **Kothar 0.6.0 or later.** Install it from Kothar's Marketplace (**⌘⇧X**) and turn it on. Web pages work right away; for
  videos and posts, press **Install** in **Settings → Link Reader**. Older versions of Kothar refuse to start it.
  Kothar versions after 0.6.2 also ask as soon as you turn it on, and keep a card in the Inbox until you've downloaded
  what it needs or said **Not now**.
- **To transcribe videos without captions:** a C++ compiler, to build whisper.cpp. On a Mac that's Apple's Command
  Line Tools (`xcode-select --install`). Transcription doesn't work on Windows yet, and Link Reader has so far only been tried on a Mac.

## What it never does

- **It never reports a failure as a result.** A block page, an "update your browser" page, a sign-in wall, a private
  post or an empty page comes back as an error saying why, and tells the agent not to guess.
- **It never signs in itself.** It uses no cookies, never copies your browser's logins, and runs no stealth browser.
  A page that needs a sign-in is read only in your own Chrome, through Kothar's Browser, when you've connected it and
  left the setting on; otherwise the read says it needs a sign-in. yt-dlp runs with `--ignore-config --no-cookies`, so
  even your own yt-dlp config can't add cookies.
- **It never reads your own computer or network.** Only public addresses are connected to: every redirect is followed
  one step at a time and checked first (the address however it's written, and the one its name leads to). Two programs
  follow redirects by themselves. yt-dlp is kept to the sites it knows (`--use-extractors default,-generic`), so a post
  can't send it to another address, but a redirect made by one of those sites isn't checked. Your Chrome may load a
  page that redirects to a private address; Link Reader then refuses to read it.
- **It never downloads in the background.** yt-dlp and Whisper are installed only when you press **Install** on its
  page in Settings, or **Download** where Kothar asks, which show their size first (about 40 MB for yt-dlp, about
  275 MB more for Whisper and its model, plus CMake for the build if the computer has none, deleted after). Every
  download is pinned and checked against its SHA-256. **Update yt-dlp** and **Remove programs** are there too; Update asks GitHub for yt-dlp's latest
  version when you press it, and downloads nothing if you have it. The copy you have keeps working until the new one is
  downloaded, checked and has run.
- **It tells you when a read failed for want of a program**, on Kothar versions after 0.6.2: its card in the Inbox comes
  back when an agent needed yt-dlp or Whisper and it isn't there, and says **yt-dlp may be out of date**, with **Update**,
  after a failure a newer yt-dlp often fixes (the site refuses the video itself with a 403, YouTube asks to prove you're
  not a bot, or yt-dlp can't make sense of the page). A video that's private, removed, age-restricted, blocked in your
  country or for members only, or a connection that drops, isn't one. The card names the site, never the link.
- **It sends nothing anywhere except the site being read** (or, through Browser, your own Chrome). No service sits in between: no Jina, no Exa, no API keys.
  Transcribing runs [whisper.cpp](https://github.com/ggml-org/whisper.cpp)'s `whisper-cli`, which only reads local
  files: there's no Python, no onnxruntime and no telemetry, and it opens no network connections.
- **It keeps only what the agent needs.** A video's audio is deleted as soon as it's transcribed. Each read is kept in
  the space's own folder, `chats/<space id>/link-reader/<site>-<post id>/`: `read.md` (what the agent got, uncut),
  `read.json` and any pictures. Reading the same link again replaces it once the
  new read is complete. If that read fails, the copy you had stays, and the agent is told it's there and how old it is.

## Settings

Two switches:

- **Transcribe videos without captions** (on). Turning it off skips Whisper's 275 MB; videos without captions then
  come back without a transcript, and the agent is told why.
- **Use Browser for pages that need sign-in** (on). Reads them in your own Chrome, in a background tab it closes
  after. It's greyed out while Browser is off.

## What it uses

`manifest.json` lists everything it does through Kothar's extension API:

| Use | Why |
|---|---|
| `tools` | The `read_link` tool; and `host.callTool`, which calls Browser's own tools (`browser_tabs`, `browser_open`, `browser_eval`) for a page that needs a sign-in. |
| `browser` | Those Browser tools act in your signed-in Chrome, so Kothar asks for this too and refuses the calls without it. |
| `setup` | Installing yt-dlp, and building Whisper and downloading its model, when you press Install or Download; updating yt-dlp when you press Update; and telling Kothar when a read needed one of them (`host.setupNeeded`). |
| `settings` | The two switches, and the folder, disk use, Update and Remove on its page. |
| `run` | Running yt-dlp, Whisper and the audio converter (`afconvert` on a Mac, else `ffmpeg`), and `tar`, CMake and the compiler while installing. |
| `network` | Fetching the page or post being read, its pictures and captions, the install's downloads, and yt-dlp's latest version when you press Update. |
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
| Marketplaces | One `fetch`, then the listing details from the page's JSON-LD and its own data (Kijiji's Next.js data, Karrot's Remix data, Facebook's script data) or, for eBay, from what the page shows |
| Any page a plain read can't get | In your Chrome through Browser: a background tab, `browser_eval` running the same extractor in the page (only the site's own parser, minified) and handing its result back in parts (one answer is cut at 8,000 characters; a big result is gzipped first, and a marketplace page's text stays behind once its listings are found), then the tab closed |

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
