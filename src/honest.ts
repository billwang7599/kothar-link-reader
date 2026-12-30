// Honest failures. A block page, a "please update your browser" page, a sign-in wall or an empty page is a failure with
// a reason, never a result: an agent handed a block page as the post will describe the block page as the post.

import { minuteOf } from './plain.ts'
import type { SavedRead } from './store.ts'

export type FailureKind =
  | 'blocked' // the site refused an automated reader (bot check, "you've been blocked", Cloudflare)
  | 'login' // the content needs a sign-in, which Link Reader never does
  | 'private' // a private account or video
  | 'browser' // the page needs a real browser (JavaScript) to show its content
  | 'not-found'
  | 'rate-limited'
  | 'empty' // the site answered, but with nothing to read
  | 'unsupported' // not a link Link Reader can read
  | 'setup' // a tool it needs isn't installed yet
  | 'needs-browser' // a plain read failed, and reading it in the user's Chrome would need Browser connected (or the setting on)
  | 'failed' // anything else, with the tool's own message

// What of Link Reader's own a read went without: a program that isn't installed, or a yt-dlp too old for the site.
export type Needs = 'yt-dlp' | 'whisper' | 'newer yt-dlp'

export class ReadError extends Error {
  readonly kind: FailureKind
  readonly saved?: SavedRead // an earlier read of the same link, still there
  readonly needs?: Needs
  constructor(kind: FailureKind, message: string, { saved, needs }: { saved?: SavedRead; needs?: Needs } = {}) {
    super(message)
    this.kind = kind
    this.saved = saved
    this.needs = needs
  }
}

export const FAILURE_TITLES: Record<FailureKind, string> = {
  blocked: 'The site blocked the reader',
  login: 'Needs a sign-in',
  private: 'Private',
  browser: 'Needs a real browser',
  'not-found': 'Not found',
  'rate-limited': 'Rate-limited',
  empty: 'Nothing to read',
  unsupported: "Can't read this link",
  setup: 'Setup needed',
  'needs-browser': 'Needs Browser',
  failed: 'Failed',
}

// Link Reader's own page, where Install is: a row of its own under Installed in Kothar's Settings.
export const SETTINGS_PATH = 'Settings → Link Reader'
// The other place to get what's missing, in a Kothar that shows it there (host.setupNeeded).
export const INBOX_DOWNLOAD = "press Download on Link Reader's card in Kothar's Inbox"

// What the agent should do next, after the reason.
export const NEXT_STEP: Partial<Record<FailureKind, string>> = {
  blocked: "Don't guess what the page says. Tell the user the site blocked automated reading, as the reason above says.",
  login: "Don't guess what it says. Tell the user it needs a sign-in, as the reason above says.",
  private: 'Link Reader reads public content only. Tell the user it is private.',
  browser: "If the user has Kothar's Browser extension, you can open the link there; otherwise tell the user.",
  'rate-limited': 'Wait before trying this site again; retrying now makes the block last longer.',
  empty: "Don't guess what the page says.",
  'needs-browser': "Don't guess what it says. Tell the user what the reason above says, or open the link with your own browser tools if you have them.",
  setup: `Ask the user to open ${SETTINGS_PATH} and press Install.`,
}

// Sign-in and challenge pages, by where a redirect ended up.
const LOGIN_PATHS = /\/(accounts\/login|login|signin|sign-in|sign_in|i\/flow\/login|checkpoint|authwall|uas\/login)(\/|\.php|$|\?)/i
const CHALLENGE_PATHS = /\/(challenge|captcha|cdn-cgi\/challenge-platform|sorry\/index)/i

type Pattern = [RegExp, FailureKind, string]

// Phrases that mean the page is a wall, not content. Strong ones count anywhere in the title or the top of the page;
// weak ones only when the page has little else to read, so an article that mentions "captcha" isn't refused.
const STRONG: Pattern[] = [
  [/you[\x27\u2019]ve been blocked by network security/i, 'blocked', 'the site answered with its "You\'ve been blocked by network security" page'],
  [/attention required!? \| cloudflare/i, 'blocked', 'Cloudflare answered with a bot check instead of the page'],
  [/^\s*just a moment\.\.\.\s*$/im, 'blocked', 'Cloudflare answered with a "Just a moment..." bot check instead of the page'],
  [/checking (?:if the site connection is secure|your browser before accessing)/i, 'blocked', 'the site answered with a browser check instead of the page'],
  [/(?:please )?(?:verify|confirm) (?:that )?you[\x27\u2019]?re (?:a human|not a (?:robot|bot))/i, 'blocked', 'the site asked to prove the reader is human'],
  [/sign in to confirm you[\x27\u2019]re not a bot/i, 'blocked', 'YouTube asked to sign in to prove the reader is not a bot'],
  [/(?:update|upgrade) (?:to the latest version of )?your browser|your browser is (?:not supported|out of date|unsupported)|unsupported browser|browser (?:is )?no longer supported/i, 'browser', 'the site answered with an "update your browser" page instead of the content'],
  [/this account is private/i, 'private', 'the account is private'],
]
const WEAK: Pattern[] = [
  [/access denied|request blocked|403 forbidden/i, 'blocked', 'the site answered "Access denied"'],
  [/(?:please )?(?:turn on|enable) javascript|javascript is (?:disabled|required)|requires javascript|you need to enable javascript/i, 'browser', 'the page needs JavaScript to show its content'],
  [/\bcaptcha\b/i, 'blocked', 'the page is a captcha'],
  [/(?:log ?in|sign ?in|sign up) to (?:see|view|continue|read|access)|you must (?:be )?(?:log(?:ged)? ?in|sign(?:ed)? ?in)|(?:log ?in|sign ?in) required|create an account to continue/i, 'login', 'the page asks to sign in before it shows the content'],
  [/page (?:not found|doesn[\x27\u2019]t exist)|this page isn[\x27\u2019]t available|content (?:isn[\x27\u2019]t|is not) available|sorry, this page isn[\x27\u2019]t available/i, 'not-found', 'the site says the page isn\'t available'],
  [/something went wrong\.? (?:try|let[\x27\u2019]s give it another shot)/i, 'browser', 'the site answered with an error page that usually means it needs a real browser'],
]

export const THIN_TEXT = 600 // characters of readable text under which weak phrases count
export const EMPTY_TEXT = 40 // characters under which a page counts as empty

export type PageCheck = { status: number; finalUrl: string; title?: string; text: string }

// Why a fetched page isn't the content, or undefined when it looks like real content.
export function pageProblem({ status, finalUrl, title = '', text }: PageCheck): ReadError | undefined {
  let path = ''
  try {
    path = new URL(finalUrl).pathname + new URL(finalUrl).search
  } catch {}
  if (LOGIN_PATHS.test(path)) return new ReadError('login', `the site sent the reader to its sign-in page (${finalUrl})`)
  if (CHALLENGE_PATHS.test(path)) return new ReadError('blocked', `the site sent the reader to a bot check (${finalUrl})`)
  if (status === 429) return new ReadError('rate-limited', 'the site answered 429 Too Many Requests')
  if (status === 404 || status === 410) return new ReadError('not-found', `the site answered ${status}: the page doesn't exist`)
  if (status === 401) return new ReadError('login', 'the site answered 401: the page needs a sign-in')
  const top = `${title}\n${text.slice(0, 1000)}`
  for (const [pattern, kind, reason] of STRONG) if (pattern.test(top)) return new ReadError(kind, reason)
  if (status === 403) return new ReadError('blocked', 'the site answered 403 Forbidden')
  if (status >= 500) return new ReadError('failed', `the site answered ${status}, a server error`)
  if (status >= 400) return new ReadError('failed', `the site answered ${status}`)
  const body = text.trim()
  if (body.length < THIN_TEXT) for (const [pattern, kind, reason] of WEAK) if (pattern.test(top)) return new ReadError(kind, reason)
  if (body.length < EMPTY_TEXT) return new ReadError('empty', body ? `the page has almost no text ("${body}")` : 'the page has no readable text')
  return undefined
}

// Sites change and yt-dlp follows them, so some of its failures end with a newer copy. Only what's known to is counted:
// telling the user to update for a failure that isn't yt-dlp's is worse than saying nothing.
const BOT_CHECK = /sign in to confirm you[\x27\u2019]?re not a bot|confirm you[\x27\u2019]re not a robot/i
// YouTube's player code, which yt-dlp has to work out; its older releases call it nsig.
const PLAYER_CODE = /(?:nsig|n challenge|signature) (?:extraction|solving) failed/i
// yt-dlp can't work that code out without a JavaScript runtime, and a newer yt-dlp doesn't bring one.
const NO_RUNTIME = /no supported javascript runtime/i
const NEWER_FIXES = [BOT_CHECK, PLAYER_CODE, /unable to download video data: HTTP Error 403/i, /unable to extract/i, /please report this issue/i]
// Too vague to count by themselves. They do when yt-dlp also says it's old, or that it couldn't work out the player code.
const NO_FORMAT = /requested format is not available|no video formats found/i
const OLD = /your yt-dlp version \([^)]*\) is older than/i
const OLD_EXPLAINS = [NO_FORMAT, /HTTP Error 40[03]\b/i, /failed to parse/i]
// About the video or the connection, whatever else yt-dlp says beside it.
const NOT_YTDLP =
  /geo[- ]?restrict|(?:in|from) your (?:country|region|location)|members[- ]only|channel[\x27\u2019]s members|join this channel|DRM|private video|video is private|(?:confirm|verify) your age|age[- ]restricted|inappropriate for some users|has been removed|video unavailable|no longer available|rate[- ]limit|premieres in|live event will begin|timed out|timeout|failed to resolve|getaddrinfo|name resolution|name or service not known|nodename nor servname|network is unreachable|no route to host|connection (?:refused|reset|aborted)|remote end closed|CERTIFICATE_VERIFY/i

// reason: yt-dlp's own line for this failure; stderr: everything it wrote.
function newerFixes(reason: string, stderr: string): boolean {
  if (NOT_YTDLP.test(reason)) return false
  const playerCode = PLAYER_CODE.test(stderr) && !NO_RUNTIME.test(stderr)
  if (NO_FORMAT.test(reason) && playerCode) return true
  return NEWER_FIXES.some((pattern) => pattern.test(reason)) || (OLD.test(stderr) && OLD_EXPLAINS.some((pattern) => pattern.test(reason)))
}

const linesOf = (stderr: string, level: 'ERROR' | 'WARNING') =>
  stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith(`${level}:`))
const saidIn = (line: string) => line.replace(/^(?:ERROR|WARNING):\s*/, '').replace(/^\[[\w:]+\]\s*(?:[\w-]+:\s*)?/, '').slice(0, 300)

// Why yt-dlp gave a video's details but no sound to download, when a newer yt-dlp often would: with
// --ignore-no-formats-error it ends well then, and says why only in a warning. undefined for any other reason.
export function soundlessProblem(stderr: string): ReadError | undefined {
  const warnings = linesOf(stderr, 'WARNING')
  if (warnings.some((line) => NOT_YTDLP.test(line))) return undefined
  const why =
    warnings.find((line) => BOT_CHECK.test(line)) ??
    (NO_RUNTIME.test(stderr) ? undefined : warnings.find((line) => PLAYER_CODE.test(line))) ??
    (OLD.test(stderr) ? warnings.find((line) => NO_FORMAT.test(line)) : undefined)
  return why === undefined ? undefined : new ReadError('failed', `yt-dlp couldn't get the video's sound (yt-dlp: ${saidIn(why)})`, { needs: 'newer yt-dlp' })
}

// yt-dlp's error, as a failure. stderr is everything it wrote; its ERROR line says why.
export function ytdlpProblem(stderr: string, code: number | null): ReadError {
  const { kind, message } = sortProblem(stderr, code)
  // A private, missing, unsupported or signed-in-only post, or a rate limit, is no fault of yt-dlp's.
  const reason = linesOf(stderr, 'ERROR').pop()
  const newer = code !== null && reason !== undefined && (kind === 'blocked' || kind === 'failed') && newerFixes(reason, stderr)
  return new ReadError(kind, message, newer ? { needs: 'newer yt-dlp' } : {})
}

function sortProblem(stderr: string, code: number | null): ReadError {
  const errorLine = linesOf(stderr, 'ERROR').pop()
  const said = (errorLine ?? stderr.trim().split('\n').pop() ?? '').replace(/^ERROR:\s*/, '').replace(/^\[[\w:]+\]\s*[\w-]*:?\s*/, '')
  const text = errorLine ?? stderr
  const why = said ? ` (yt-dlp: ${said.slice(0, 300)})` : code === null ? ' (yt-dlp timed out)' : ` (yt-dlp exited with code ${code})`
  if (BOT_CHECK.test(text)) return new ReadError('blocked', `YouTube asked to sign in to prove the reader isn't a bot${why}`)
  if (/HTTP Error 429|Too Many Requests|rate[- ]limit(?:ed)? reached|rate-limit/i.test(text) && !/login required/i.test(text)) return new ReadError('rate-limited', `the site is rate-limiting this computer${why}`)
  if (/empty media response/i.test(text)) return new ReadError('login', `Instagram gave nothing for this post: it may need a sign-in, or not exist${why}`)
  if (/private (?:video|account|post)|this account is private|video is private/i.test(text)) return new ReadError('private', `the post is private${why}`)
  if (/login required|log in|sign in|use --cookies|--cookies-from-browser|age[- ]restricted|inappropriate for some users|authentication/i.test(text)) return new ReadError('login', `the post can only be seen signed in${why}`)
  if (/HTTP Error 404|not found|does not exist|video unavailable|has been removed|no longer available|this post is unavailable/i.test(text)) return new ReadError('not-found', `the post isn't there${why}`)
  if (/HTTP Error 403|forbidden|blocked/i.test(text)) return new ReadError('blocked', `the site refused the reader${why}`)
  if (/unsupported url|no suitable extractor/i.test(text)) return new ReadError('unsupported', `yt-dlp doesn't know this kind of link${why}`)
  if (code === null) return new ReadError('failed', `yt-dlp took too long${why}`)
  return new ReadError('failed', `yt-dlp couldn't read it${why}`)
}

// Bot checks that come as a page of their own, known by what's in its HTML rather than its words (it often has none
// until its script runs). Only on a small page: a real page may load the same vendor's script.
const CHALLENGES: [RegExp, string][] = [
  [/AwsWafIntegration|\.awswaf\.com\//, 'an AWS bot check'],
  [/captcha-delivery\.com/, 'a DataDome bot check'],
  [/id="px-captcha"|\/px\/captcha/, 'a PerimeterX bot check'],
  [/<title>\s*Pardon Our Interruption/i, 'its "Pardon Our Interruption" bot check'],
  [/_Incapsula_Resource|incapsula incident/i, 'an Imperva bot check'],
]
export function challengeOf(html: string): ReadError | undefined {
  if (html.length > 60_000) return undefined
  const hit = CHALLENGES.find(([pattern]) => pattern.test(html))
  return hit && new ReadError('blocked', `the site answered with ${hit[1]} instead of the page`)
}

// inbox: this Kothar shows the user a card with a Download button for what's missing.
export function failureText(url: string, error: ReadError, { inbox = false }: { inbox?: boolean } = {}): string {
  const next = error.kind === 'setup' && inbox ? `Ask the user to ${INBOX_DOWNLOAD}, or Install in ${SETTINGS_PATH}.` : NEXT_STEP[error.kind]
  const older = error.saved && `An older copy of this link, read on ${minuteOf(error.saved.readAt)}, is still saved in ${error.saved.file}. If you use it, say how old it is.`
  return [`Couldn't read ${url}`, `${FAILURE_TITLES[error.kind]}: ${error.message}.`.replace(/\.\.$/, '.'), next, older].filter(Boolean).join('\n')
}
