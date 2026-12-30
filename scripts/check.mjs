// Checks the built extension as Kothar will before it runs it, with Kothar's own checks (from the Kothar source, see
// scripts/kothar.mjs): manifest.json is valid, main.mjs is one self-contained ES module under 5 MB whose default export is
// the extension the manifest names, and it does nothing its manifest's "uses" doesn't list, whether through an
// Extension field, a host call or Node's own APIs. Run after npm run build.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { requireKothar } from './kothar.mjs'

const kothar = requireKothar()
const core = (file) => import(pathToFileURL(join(kothar, 'packages/core/src', file)).href)
const { checkExtensionManifest, MAX_EXTENSION_BYTES } = await core('catalog-check.ts')
// Kothar 0.6.1 keeps these in two files of their own; 0.6.0 has them all in extensions.ts.
const split = existsSync(join(kothar, 'packages/core/src/extension-uses.ts'))
const { usesOf, nodeUsesOf, HOST_USES, FREE_HOST_CALLS, TOOL_USES } = split ? { ...(await core('extension-uses.ts')), ...(await core('main-scan.ts')) } : await core('extensions.ts')

const fail = (message) => {
  console.error(`FAIL ${message}`)
  process.exit(1)
}

let manifest
try {
  manifest = checkExtensionManifest(JSON.parse(readFileSync('manifest.json', 'utf8')))
} catch (error) {
  fail(`manifest.json: ${error.message}`)
}
const tag = process.env.GITHUB_REF_NAME
if (tag?.startsWith('v') && tag !== `v${manifest.version}`) fail(`the tag ${tag} doesn't match manifest.json's version ${manifest.version}`)

let size
try {
  size = statSync('main.mjs').size
} catch {
  fail('there is no main.mjs: run npm run build')
}
if (size > MAX_EXTENSION_BYTES) fail(`main.mjs is over ${MAX_EXTENSION_BYTES} bytes`)
const source = readFileSync('main.mjs', 'utf8')
const imported = [...source.matchAll(/(?:^|[\s;])(?:import|export)\b[^'"`]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g)]
  .map((m) => m[1] ?? m[2])
  .filter((name) => !name.startsWith('node:'))
if (imported.length) fail(`main.mjs imports ${imported.join(', ')}; bundle everything except node: built-ins`)

const extension = (await import(pathToFileURL('main.mjs').href)).default
if (!extension || typeof extension !== 'object') fail('main.mjs has no default export')
if (extension.id !== manifest.id) fail(`the extension's id "${extension.id}" isn't manifest.json's "${manifest.id}"`)

// Host calls, read from the text: every host.<call> main.mjs makes must be free or listed.
// A property named host (`.host?.childNodes`, a shadow root's) isn't the extension's host.
const calls = [...new Set([...source.matchAll(/(?<![.\w$])host\??\.(\w+)/g)].map((m) => m[1]))]
// Host calls that some Kothars Link Reader runs on don't have (.kothar-ref's may be one), with the use each needs. main.mjs
// may only ever make them as host.<call>?.(…).
const NEWER_HOST_USES = { setupNeeded: 'setup' }
for (const call of Object.keys(NEWER_HOST_USES)) if (new RegExp(`(?<![.\\w$])host\\??\\.${call}\\s*\\(`).test(source)) fail(`main.mjs calls host.${call}(…), which Kothar 0.6.2 and older don't have: write host.${call}?.(…)`)
const HOST_CALL_USES = { ...NEWER_HOST_USES, ...HOST_USES }
const closed = calls.filter((call) => !(call in HOST_CALL_USES) && !FREE_HOST_CALLS.includes(call))
if (closed.length) fail(`main.mjs calls host.${closed.join(', host.')}, which community extensions can't use`)
// A core feature whose tools need a use of their own (Kothar 0.6's TOOL_USES: Browser needs "browser"): calling one of
// its tools (browser_open…) through host.callTool needs that use listed, or Kothar refuses the call.
const toolUses = calls.includes('callTool')
  ? Object.entries(TOOL_USES).filter(([owner]) => new RegExp(`['"\`]${owner}_\\w+['"\`]`).test(source)).map(([, use]) => use)
  : []
const needed = [...usesOf(extension), ...nodeUsesOf(source), ...calls.map((call) => HOST_CALL_USES[call]).filter(Boolean), ...toolUses]
const unlisted = [...new Set(needed)].filter((use) => !manifest.uses.includes(use))
if (unlisted.length) fail(`the extension uses ${unlisted.map((u) => `"${u}"`).join(', ')} without listing it in manifest.json`)
// Kothar's text check for Node's APIs can miss a use: it doesn't parse regex literals, so a quote inside one in a bundled
// library (entities' /["&'<>…]/) flips what it takes for strings, and later code can read as text. A Node use the check
// didn't see is kept, with a warning, as long as the source really uses it.
const SOURCE_USES = { network: /(?<![\w$.])fetch\s*\(/, files: /from\s+["']node:fs["']/, run: /from\s+["']node:child_process["']/ }
const unused = manifest.uses.filter((use) => !needed.includes(use))
const missed = unused.filter((use) => SOURCE_USES[use]?.test(source))
for (const use of missed) console.warn(`warn Kothar's text check didn't see "${use}", but main.mjs uses it, so it stays listed`)
const reallyUnused = unused.filter((use) => !missed.includes(use))
if (reallyUnused.length) fail(`manifest.json lists ${reallyUnused.map((u) => `"${u}"`).join(', ')}, which the extension doesn't use`)
console.log(`ok   ${manifest.id} ${manifest.version} (uses ${manifest.uses.join(', ')})`)
