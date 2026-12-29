import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { failureText, pageProblem, ReadError, soundlessProblem, ytdlpProblem } from './honest.ts'
import { readHtml } from './web.ts'

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
const check = (name: string, status = 200, finalUrl = 'https://example.com/post') => {
  const page = readHtml(fixture(name), finalUrl)
  return pageProblem({ status, finalUrl, title: page.title, text: page.text })
}

describe('pages that are walls, not content, are failures', () => {
  it("Reddit's block page (served with 200 or 403) is 'blocked', never the post", () => {
    expect(check('reddit-blocked.html')?.kind).toBe('blocked')
    expect(check('reddit-blocked.html', 403)?.kind).toBe('blocked')
    expect(check('reddit-blocked.html')?.message).toMatch(/blocked by network security/)
  })

  it("Instagram's 'update your browser' page is a failure", () => {
    const problem = check('instagram-update-browser.html')
    expect(problem?.kind).toBe('browser')
    expect(problem?.message).toMatch(/update your browser/)
  })

  it("Cloudflare's bot check is 'blocked'", () => {
    expect(check('cloudflare.html', 403)?.kind).toBe('blocked')
    expect(check('cloudflare.html', 200)?.kind).toBe('blocked')
  })

  it('a redirect to a sign-in page is a sign-in wall', () => {
    expect(pageProblem({ status: 200, finalUrl: 'https://www.instagram.com/accounts/login/?next=/p/abc/', text: 'Log in to Instagram' })?.kind).toBe('login')
    expect(pageProblem({ status: 200, finalUrl: 'https://www.linkedin.com/authwall?trk=x', text: 'Join LinkedIn' })?.kind).toBe('login')
    expect(pageProblem({ status: 200, finalUrl: 'https://x.com/i/flow/login', text: '' })?.kind).toBe('login')
  })

  it('a short page asking to sign in is a sign-in wall', () => {
    expect(pageProblem({ status: 200, finalUrl: 'https://example.com/a', title: 'Members', text: 'Log in to see this post. Create an account to continue.' })?.kind).toBe('login')
  })

  it('an empty page is empty, with HTTP errors named', () => {
    expect(pageProblem({ status: 200, finalUrl: 'https://example.com/', text: '' })?.kind).toBe('empty')
    expect(pageProblem({ status: 404, finalUrl: 'https://example.com/', text: 'whatever' })?.kind).toBe('not-found')
    expect(pageProblem({ status: 429, finalUrl: 'https://example.com/', text: 'slow down' })?.kind).toBe('rate-limited')
    expect(pageProblem({ status: 503, finalUrl: 'https://example.com/', text: 'x'.repeat(2000) })?.kind).toBe('failed')
  })

  it("a real article passes, even one that mentions a captcha and 'Sign in to comment'", () => {
    expect(check('article.html')).toBeUndefined()
  })
})

describe("yt-dlp's errors", () => {
  it.each([
    ['ERROR: [Instagram] DgYNfWAIOp2: Requested content is not available, rate-limit reached or login required. Use --cookies', 'login'],
    ["ERROR: [youtube] abc: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies", 'blocked'],
    ['ERROR: [youtube] abc: Private video. Sign in if you\'ve been granted access to this video', 'private'],
    ['ERROR: [youtube] abc: Video unavailable. This video has been removed by the uploader', 'not-found'],
    ['ERROR: unable to download video data: HTTP Error 429: Too Many Requests', 'rate-limited'],
    ['ERROR: Unsupported URL: https://example.com/', 'unsupported'],
    ['ERROR: [TikTok] 123: Unable to extract webpage video data', 'failed'],
  ])('%s → %s', (stderr, kind) => {
    const error = ytdlpProblem(`WARNING: something\n${stderr}\n`, 1)
    expect(error.kind).toBe(kind)
    expect(error.message).toContain('yt-dlp:')
  })

  it('a timeout says so', () => {
    expect(ytdlpProblem('', null).message).toMatch(/too long|timed out/)
  })
})

const REPORT = '; please report this issue on  https://github.com/yt-dlp/yt-dlp/issues?q= , filling out the appropriate issue template. Confirm you are on the latest version using  yt-dlp -U'
const OLD = 'WARNING: Your yt-dlp version (2026.03.17) is older than 90 days!\n         It is strongly recommended to always use the latest version.\n         Run "yt-dlp --update" or "yt-dlp -U" to update.\n         To suppress this warning, add --no-update to your command/config.\n'
const NSIG = 'WARNING: [youtube] abc: nsig extraction failed: Some formats may be missing\n'
const N = 'WARNING: [youtube] abc: n challenge solving failed: Some (or all) formats may be missing. Ensure you have a supported JavaScript runtime and challenge solver script distribution installed.\n'
const SIGNATURE = 'WARNING: [youtube] abc: Signature solving failed: Some (or all) formats may be missing.\n'
const NO_RUNTIME = 'WARNING: [youtube] No supported JavaScript runtime could be found. Only deno is enabled by default; to use another runtime add  --js-runtimes RUNTIME[:PATH]\n'
const NO_FORMAT = 'ERROR: [youtube] abc: Requested format is not available. Use --list-formats for a list of available formats'

describe('a failure a newer yt-dlp often fixes', () => {
  it.each([
    ['a 403 on the media itself', 'ERROR: unable to download video data: HTTP Error 403: Forbidden'],
    ["a page yt-dlp can't make sense of", `ERROR: [youtube] abc: Unable to extract yt initial data${REPORT}`],
    ["a page yt-dlp can't make sense of, without its report line", 'ERROR: [TikTok] 123: Unable to extract webpage video data'],
    ["YouTube's bot check", "ERROR: [youtube] abc: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies for the authentication"],
    ["YouTube's bot check, with a curly apostrophe", 'ERROR: [youtube] abc: Sign in to confirm you\u2019re not a bot. Use --cookies-from-browser or --cookies'],
    ['nsig extraction', `${NSIG}${NO_FORMAT}`],
    ['the n challenge', `${N}${NO_FORMAT}`],
    ['the signature', `${SIGNATURE}${NO_FORMAT}`],
    ['the signature, as the error itself', 'ERROR: [youtube] abc: Signature extraction failed: Some formats may be missing'],
    ["yt-dlp's own request to report it", `ERROR: [Instagram] abc: An extractor error has occurred. (caused by KeyError('title'))${REPORT}`],
    ['an old copy the site refuses', `${OLD}ERROR: [youtube] abc: Unable to download API page: HTTP Error 403: Forbidden (caused by <HTTPError 403: Forbidden>)`],
    ['an old copy that finds no format', `${OLD}${NO_FORMAT}`],
  ])('%s', (_, stderr) => {
    expect(ytdlpProblem(stderr, 1).needs).toBe('newer yt-dlp')
  })

  it.each([
    ['private', "ERROR: [youtube] abc: Private video. Sign in if you've been granted access to this video"],
    ['removed', 'ERROR: [youtube] abc: Video unavailable. This video has been removed by the uploader'],
    ['age-restricted', 'ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate for some users. Use --cookies-from-browser or --cookies'],
    ['geo-blocked', 'ERROR: [youtube] abc: The uploader has not made this video available in your country'],
    ['geo-blocked, on copyright grounds', 'ERROR: [youtube] abc: Video unavailable. This video contains content from X, who has blocked it in your country on copyright grounds'],
    ['geo-blocked, by location', `ERROR: [x] abc: This video is not available from your location due to geo restriction${REPORT}`],
    ['members-only', "ERROR: [youtube] abc: Join this channel to get access to members-only content like this video, and other exclusive perks."],
    ["for a channel's members", "ERROR: [youtube] abc: This video is available to this channel's members on level: Fan. Join this channel to get access to members-only content"],
    ['an unsupported link', 'ERROR: Unsupported URL: https://example.com/'],
    ['no network', "ERROR: [youtube] abc: Unable to download webpage: [Errno 8] nodename nor servname provided, or not known (caused by TransportError('[Errno 8] nodename nor servname provided, or not known'))"],
    ['no network, said as a bug', `ERROR: [youtube] abc: Unable to download webpage: Failed to resolve 'www.youtube.com' (caused by TransportError)${REPORT}`],
    ['a dropped connection', "ERROR: unable to download video data: [Errno 54] Connection reset by peer"],
    ['a slow site', `ERROR: [youtube] abc: Unable to download API page: The read operation timed out${REPORT}`],
    ['a sign-in the site requires', 'ERROR: [Instagram] abc: Requested content is not available, rate-limit reached or login required. Use --cookies'],
    ['a rate limit', 'ERROR: unable to download video data: HTTP Error 429: Too Many Requests'],
    ['a 403 on the page, not the media', 'ERROR: [TikTok] 123: Unable to download webpage: HTTP Error 403: Forbidden (caused by <HTTPError 403: Forbidden>)'],
    ['a post without a video', 'ERROR: [twitter] 20: No video could be found in this tweet'],
    ['a video that is not out yet', 'ERROR: [youtube] abc: Premieres in 3 hours'],
    ['protected by DRM', `ERROR: [youtube] abc: This video is DRM protected${REPORT}`],
    ["a format that isn't there, for no known reason", NO_FORMAT],
    ["a computer with no JavaScript runtime, which an update doesn't bring", `${NO_RUNTIME}${N}${NO_FORMAT}`],
    ['anything it says nothing about', ''],
  ])('not when it is %s', (_, stderr) => {
    expect(ytdlpProblem(stderr, 1).needs).toBeUndefined()
    // An old copy says so on every read, whatever the reason this one failed.
    if (stderr !== NO_FORMAT && !stderr.includes('on the page') && !/webpage: HTTP Error 403/.test(stderr) && !stderr.startsWith(NO_RUNTIME)) expect(ytdlpProblem(`${OLD}${stderr}`, 1).needs).toBeUndefined()
  })

  it('not when it took too long, whatever it had said by then', () => {
    expect(ytdlpProblem(`${OLD}${NSIG}`, null).needs).toBeUndefined()
  })

  // With --ignore-no-formats-error yt-dlp gives a video's details and exits 0, and says only in a warning why there's no
  // sound or picture to download.
  it.each([
    ["YouTube's bot check", "WARNING: [youtube] Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies", true],
    ['nsig extraction', NSIG, true],
    ['the n challenge', N, true],
    ['the signature', SIGNATURE, true],
    ['an old copy that finds no format', `${OLD}WARNING: [youtube] No video formats found!`, true],
    ['an old copy, and no reason', OLD, false],
    ['no JavaScript runtime', `${NO_RUNTIME}${N}`, false],
    ['its age', `${NSIG}WARNING: [youtube] Sign in to confirm your age. This video may be inappropriate for some users`, false],
    ['its country', `${N}WARNING: [youtube] The uploader has not made this video available in your country`, false],
    ['members only', `${N}WARNING: [youtube] Join this channel to get access to members-only content like this video`, false],
    ['private', `${N}WARNING: [youtube] Private video. Sign in if you've been granted access to this video`, false],
    ['removed', `${N}WARNING: [youtube] This video has been removed by the uploader`, false],
    ['DRM', `${N}WARNING: [youtube] This video is DRM protected`, false],
    ['a warning about something else', `WARNING: [youtube] Failed to parse user PREF cookie${REPORT}`, false],
    ['nothing', '', false],
  ])('a video with no sound to download, because of %s', (_, stderr, newer) => {
    expect(soundlessProblem(stderr)?.needs).toBe(newer ? 'newer yt-dlp' : undefined)
  })
})

it("a missing program's next step names the Inbox's card only where Kothar has one", () => {
  const missing = new ReadError('setup', "yt-dlp isn't installed yet")
  expect(failureText('https://youtu.be/x', missing)).toMatch(/\nAsk the user to open Settings → Link Reader and press Install\.$/)
  expect(failureText('https://youtu.be/x', missing, { inbox: true })).toMatch(/\nAsk the user to press Download on Link Reader's card in Kothar's Inbox, or Install in Settings → Link Reader\.$/)
  const private_ = new ReadError('private', 'the post is private')
  expect(failureText('https://youtu.be/x', private_, { inbox: true })).toBe(failureText('https://youtu.be/x', private_))
})

it('a failure tells the agent not to guess', () => {
  const text = failureText('https://www.reddit.com/r/x/comments/1/', new ReadError('blocked', 'Reddit answered with its block page'))
  expect(text).toMatch(/^Couldn't read https:\/\/www\.reddit\.com/)
  expect(text).toMatch(/The site blocked the reader: Reddit answered with its block page\./)
  expect(text).toMatch(/Don't guess/)
})
