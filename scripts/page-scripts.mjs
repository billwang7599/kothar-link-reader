// The extractor Link Reader runs in a page through Browser's browser_eval, built once per site: extractPage (src/extract.ts)
// with its site fixed and minified, so a read sends only its own site's parser and no comments or long names. Every
// "opts.site" in extractPage becomes the site's name, and esbuild drops the branches that can't run. build.mjs and
// vitest.config.ts hand the result to src/browser.ts as LINK_READER_PAGE_SCRIPTS, a string of JSON; without it (src run some other way),
// browser.ts sends extractPage whole. '*' is the one for any other site.
import { transformSync } from 'esbuild'

export const PAGE_SCRIPT_SITES = ['facebook', 'karrot', 'kijiji', 'ebay', '*']

export async function pageScripts() {
  const { extractPage } = await import('../src/extract.ts')
  const source = extractPage.toString()
  // extractPage compares opts.site with a site's name and nothing else; a new use would need a look here first.
  const uses = source.match(/\bopts\.site\b/g)?.length ?? 0
  const compared = source.match(/\bopts\.site\s*[!=]==\s*(['"])\w+\1/g)?.length ?? 0
  if (!uses || uses !== compared) throw new Error(`page-scripts: extractPage uses opts.site ${uses} times, ${compared} of them comparisons`)
  const scripts = {}
  for (const site of PAGE_SCRIPT_SITES) {
    const fixed = source.replace(/\bopts\.site\b/g, JSON.stringify(site === '*' ? '' : site))
    const { code } = transformSync(`__keep(${fixed})`, { minify: true, target: 'es2022', charset: 'utf8' })
    const m = code.match(/^__keep\(([\s\S]*)\);\s*$/)
    if (!m) throw new Error(`page-scripts: esbuild's output for ${site} isn't one function`)
    scripts[site] = m[1]
  }
  return scripts
}
