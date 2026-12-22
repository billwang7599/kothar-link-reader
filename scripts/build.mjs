// Bundles src/index.ts and what it uses (linkedom and Readability) into main.mjs: one ES module that imports only Node's
// built-ins, as Kothar requires.
import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { pageScripts } from './page-scripts.mjs'

// linkedom's ShadowRoot names its constructor's parameter `host`, which a reader of main.mjs (and scripts/check.mjs)
// would take for a call on the extension's host. Renamed here; it changes nothing it does.
const renameHost = {
  name: 'rename-host',
  setup(b) {
    b.onLoad({ filter: /linkedom[\\/]esm[\\/]interface[\\/]shadow-root\.js$/ }, async (args) => ({
      contents: (await readFile(args.path, 'utf8')).replace(/constructor\(host\)/g, 'constructor(shadowHost)').replace(/\bsuper\(host\./g, 'super(shadowHost.').replace(/this\.host = host;/g, 'this.host = shadowHost;'),
      loader: 'js',
    }))
  },
}

await build({
  entryPoints: ['src/index.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  outfile: 'main.mjs',
  legalComments: 'inline',
  banner: { js: "// Kothar's Link Reader extension (MIT). Source: https://github.com/billwang7599/kothar-link-reader" },
  plugins: [renameHost],
  // The extractor browser_eval sends, per site and minified (page-scripts.mjs).
  define: { LINK_READER_PAGE_SCRIPTS: JSON.stringify(JSON.stringify(await pageScripts())) },
  logLevel: 'info',
})
