// Captions: which track to ask for (English first, then the video's own language, never a run of languages), and turning
// YouTube's json3 or a WebVTT file into plain text.

export type Track = { ext: string; url: string; name?: string }
export type Tracks = Record<string, Track[]>
export type Pick = { language: string; auto: boolean; track: Track }

const FORMATS = ['json3', 'vtt', 'srv1', 'ttml', 'srt']
const isEnglish = (lang: string) => lang === 'en' || lang.startsWith('en-') || lang.startsWith('en_') || lang === 'eng' || lang.startsWith('eng-')
const real = (lang: string) => lang !== 'live_chat' && lang !== 'rechat' && !lang.startsWith('danmaku')

function best(tracks: Track[] | undefined): Track | undefined {
  if (!tracks?.length) return undefined
  for (const ext of FORMATS) {
    const hit = tracks.find((t) => t.ext === ext)
    if (hit) return hit
  }
  return undefined
}

// One track, in this order: the uploader's English captions; YouTube's English captions of an English video; the
// uploader's captions in the video's own language; YouTube's captions in the video's own language (-orig); YouTube's
// English translation last. Only one track is ever fetched: asking for many, or a translation first, gets YouTube to
// rate-limit the computer for an hour.
export function pickTrack(subtitles: Tracks | undefined, auto: Tracks | undefined, videoLanguage?: string | null): Pick | undefined {
  const own = Object.keys(subtitles ?? {}).filter(real)
  const generated = Object.keys(auto ?? {}).filter(real)
  const lang = videoLanguage ?? undefined
  const tries: [string | undefined, boolean][] = [
    [own.find((l) => l === 'en') ?? own.find(isEnglish), false],
    [generated.find((l) => l === 'en-orig') ?? (lang === undefined || isEnglish(lang) ? generated.find((l) => l === 'en') : undefined), true],
    [lang ? own.find((l) => l === lang || l.startsWith(`${lang}-`)) : own[0], false],
    [lang ? generated.find((l) => l === `${lang}-orig`) : generated.find((l) => l.endsWith('-orig')), true],
    [own[0], false],
    [generated.find((l) => l === 'en'), true],
  ]
  for (const [language, isAuto] of tries) {
    if (!language) continue
    const track = best((isAuto ? auto : subtitles)?.[language])
    if (track) return { language: language.replace(/-orig$/, ''), auto: isAuto, track }
  }
  return undefined
}

const tidy = (text: string) =>
  text
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.!?;:])/g, '$1')
    .trim()

const decode = (text: string) =>
  text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')

// YouTube's json3: events with segments of text.
export function json3Text(json: string): string {
  const data = JSON.parse(json) as { events?: { segs?: { utf8?: string }[] }[] }
  return tidy((data.events ?? []).map((event) => (event.segs ?? []).map((seg) => seg.utf8 ?? '').join('')).join(' '))
}

// WebVTT (and SRT): cue text without timings or tags, with the repeats of rolling auto-captions taken out.
export function vttText(vtt: string): string {
  const lines: string[] = []
  for (const raw of vtt.replace(/\r/g, '').split('\n')) {
    const line = raw.trim()
    if (!line || line === 'WEBVTT' || /^(Kind|Language|NOTE|STYLE|REGION)\b/.test(line) || /^\d+$/.test(line) || line.includes('-->')) continue
    const text = decode(line.replace(/<[^>]+>/g, '')).trim()
    if (!text) continue
    if (lines[lines.length - 1] === text) continue
    lines.push(text)
  }
  // Rolling captions repeat the previous line as the start of the next cue.
  const out: string[] = []
  for (const line of lines) {
    const last = out[out.length - 1]
    if (last && line.startsWith(last)) out[out.length - 1] = line
    else if (last && last.endsWith(line)) continue
    else out.push(line)
  }
  return tidy(out.join(' '))
}

// XML formats (srv1, ttml): text in tags.
export function xmlText(xml: string): string {
  return tidy(decode(xml.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')))
}

export function captionText(ext: string, body: string): string {
  if (ext === 'json3') return json3Text(body)
  if (ext === 'vtt' || ext === 'srt') return vttText(body)
  return xmlText(body)
}
