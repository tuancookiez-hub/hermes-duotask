// Renders every DuoTask view with real React to catch runtime errors (undefined names, bad children).
// Needs a React install: node tests/render_check.mjs <path-to-node_modules>
import { register } from 'node:module'
import { pathToFileURL } from 'node:url'

const modules = process.argv[2]
if (!modules) throw new Error('Pass the node_modules folder that has react and react-dom.')
globalThis.__DT_MODULES = pathToFileURL(modules.replace(/\/?$/, '/')).href
register('./render_hooks.mjs', import.meta.url, { data: { modules: globalThis.__DT_MODULES } })

const React = await import(globalThis.__DT_MODULES + 'react/index.js')
const { renderToString } = await import(globalThis.__DT_MODULES + 'react-dom/server.node.js')
const sdk = await import('./render_sdk.mjs')
const mod = await import('../desktop/plugin.js')

globalThis.document = { getElementById: () => null, head: { appendChild: () => {} }, createElement: () => ({ remove() {} }) }
globalThis.window = { addEventListener() {}, removeEventListener() {} }

const regs = []
mod.default.register({
  storage: { get: (_k, f) => f, set() {} },
  onEvent() {},
  registerMany: (list) => regs.push(...list),
  setTimeout() {},
  setInterval() {},
  rest: async () => ({ ok: true }),
  os: {}
})
const page = regs.find((r) => r.area === 'routes').render
const atoms = mod.internals.atoms
let failures = 0
for (const [view, selected, mode] of [['everything', null, 'overview'], ['tasks', null, 'overview'], ['files', null, 'overview'], ['everything', 'a', 'overview'], ['tasks', 'b', 'chat'], ['tasks', 'a', 'overview']]) {
  atoms.$view.set(view)
  atoms.$selected.set(selected)
  atoms.$mode.set(mode)
  try {
    const html = renderToString(page())
    console.log(`ok   ${view}${selected ? ' + panel ' + selected + ' ' + mode : ''} (${html.length} chars)`)
  } catch (err) {
    failures += 1
    console.log(`FAIL ${view} ${selected || ''} ${mode}: ${err.stack.split('\n').slice(0, 3).join(' | ')}`)
  }
}
process.exit(failures ? 1 : 0)
