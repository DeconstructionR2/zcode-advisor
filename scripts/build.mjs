import { build } from 'esbuild'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import './build-relay.mjs'
import { out } from './output-root.mjs'
import { withVersion } from './manifest-version.mjs'

const options = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outdir: out,
  outExtension: { '.js': '.mjs' },
  logLevel: 'info',
  metafile: true,
  banner: {
    js: `import {createRequire as __createRequire} from 'node:module';const require=__createRequire(import.meta.url);`,
  },
}
const backend = await build({
  ...options,
  entryPoints: {
    server: 'src/mcp/server.ts',
    hook: 'src/hooks/cli.ts',
    cdp: 'widget/cdp.ts',
    'zcode-pro': 'widget/zcode-pro.ts',
    standalone: 'widget/standalone.ts',
  },
})
const browser = {
  platform: 'browser',
  target: 'chrome120',
  bundle: true,
  format: 'iife',
  minify: true,
  legalComments: 'inline',
  metafile: true,
}
const widget = await build({
  ...browser,
  entryPoints: ['widget/extension.ts'],
  globalName: 'AdvisorExtension',
  outfile: join(out, 'extension.js'),
})
const panel = await build({
  ...browser,
  entryPoints: ['src/ui/panel.ts'],
  write: false,
  pure: ['console.debug'],
})
const js = panel.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')
writeFileSync(
  join(out, 'panel.html'),
  `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Advisor</title></head><body><main id="app"></main><script>${js}</script></body></html>`,
)

copyFileSync('widget/start-advisor.cmd', join(out, 'start-advisor.cmd'))
copyFileSync('widget/start-advisor.sh', join(out, 'start-advisor.sh'))
if (process.platform !== 'win32') chmodSync(join(out, 'start-advisor.sh'), 0o755)

// Marketplace installs copy the whole tree. Stage a positive list, never the checkout.
const stage = join(out, 'marketplace')
// Start from an empty tree so a file removed or renamed since the last build
// cannot ship inside the package.
rmSync(stage, { recursive: true, force: true })
// package.json is the only place the version is written by hand. The two manifests
// in the package take it from there, as the server and the panel do.
const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
const manifests = new Set(['marketplace.json', '.zcode-plugin/plugin.json'])
for (const path of [
  'marketplace.json',
  '.zcode-plugin/plugin.json',
  'hooks/hooks.json',
  'commands/advisor.md',
  'LICENSE',
  'dist/panel.html',
  'dist/server.mjs',
  'dist/hook.mjs',
  'dist/cdp.mjs',
  'dist/zcode-pro.mjs',
  'dist/standalone.mjs',
  'dist/start-advisor.cmd',
  'dist/start-advisor.sh',
  'dist/extension.js',
]) {
  mkdirSync(join(stage, dirname(path)), { recursive: true })
  // Files keep their installation paths; built files are read from `out`.
  const source = path.startsWith('dist/') ? join(out, path.slice('dist/'.length)) : path
  if (manifests.has(path))
    writeFileSync(join(stage, path), withVersion(readFileSync(source, 'utf8'), version))
  else copyFileSync(source, join(stage, path))
}
if (process.platform !== 'win32') chmodSync(join(stage, 'dist/start-advisor.sh'), 0o755)
if (process.platform === 'win32') copyFileSync(join(out, 'relay.exe'), join(stage, 'dist/relay.exe'))
else {
  const file = join(stage, 'hooks/hooks.json')
  const { hooks } = JSON.parse(readFileSync(file, 'utf8'))
  for (const group of Object.values(hooks).flat())
    for (const h of group.hooks)
      if (h.command.endsWith('relay.exe')) {
        h.command = 'node'
        h.args = ['--disable-warning=ExperimentalWarning', '${ZCODE_PLUGIN_ROOT}/dist/hook.mjs']
      }
  writeFileSync(file, JSON.stringify({ hooks }, null, 2))
}
const packages = new Set()
for (const bundle of [backend, panel, widget])
  for (const output of Object.values(bundle.metafile.outputs)) {
    for (const [path, entry] of Object.entries(output.inputs)) {
      const pkg = path.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1]
      if (pkg && entry.bytesInOutput) packages.add(pkg)
    }
  }
let notices = readFileSync('THIRD_PARTY_NOTICES.txt', 'utf8')
for (const pkg of [...packages].sort()) {
  const { name, version: release } = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))
  const license = readdirSync(pkg).find((f) => /^licen[cs]e(\.(md|txt))?$/i.test(f))
  if (!license) throw Error(`Missing license: ${name}`)
  notices += `\n${name} ${release}\n${readFileSync(join(pkg, license), 'utf8')}\n`
}
writeFileSync(join(stage, 'THIRD_PARTY_NOTICES.txt'), notices)
console.log(`Built MCP Apps panel, Composer extension and ${relative(process.cwd(), stage)} (${packages.size} dependency notices).`)
