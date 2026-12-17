import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { failureText, pageProblem, ReadError, ytdlpProblem } from './honest.ts'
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

it('a failure tells the agent not to guess', () => {
  const text = failureText('https://www.reddit.com/r/x/comments/1/', new ReadError('blocked', 'Reddit answered with its block page'))
  expect(text).toMatch(/^Couldn't read https:\/\/www\.reddit\.com/)
  expect(text).toMatch(/The site blocked the reader: Reddit answered with its block page\./)
  expect(text).toMatch(/Don't guess/)
})
