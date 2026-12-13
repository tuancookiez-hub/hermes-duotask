// Renders every DuoTask view with real React to catch runtime errors (undefined names, bad children).
// Needs a React install: node tests/render_check.mjs <path-to-node_modules>
import { register } from 'node:module'
import { pathToFileURL } from 'node:url'

const modules = process.argv[2]
if (!modules) throw new Error('Pass the node_modules folder that has react and react-dom.')
globalThis.__DT_MODULES = pathToFileURL(modules.replace(/\/?$/, '/')).href
register('./render_hooks.mjs', import.meta.url, { data: { modules: globalThis.__DT_MODULES } })

const { renderToString } = await import('react-dom/server')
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
for (const [view, selected, mode, tab = 'all'] of [['tasks', null, 'overview', 'suggested'], ['tasks', null, 'overview', 'scheduled'], ['everything', null, 'overview'], ['tasks', null, 'overview'], ['files', null, 'overview'], ['everything', 'a', 'overview'], ['tasks', 'b', 'chat'], ['tasks', 'a', 'overview'], ['tasks', 'm', 'overview'], ['tasks', 'cc:x1', 'overview']]) {
  atoms.$view.set(view)
  atoms.$selected.set(selected)
  atoms.$mode.set(mode)
  atoms.$tab.set(tab)
  try {
    const html = renderToString(page())
    if (process.env.DT_SHOTS) (await import('node:fs')).writeFileSync(`${process.env.DT_SHOTS}/${view}-${tab}-${String(selected || 'none').replace(/[^a-z0-9]/gi, '_')}-${mode}.html`, `<!doctype html><html class='dark'><head>${process.env.DT_HEAD || ''}<style>.h-full{height:100%}body{margin:0;height:820px}${mod.internals.css}</style></head><body>${html}</body></html>`)
    if (process.env.DT_SHOT && view === 'tasks' && selected === 'a') (await import('node:fs')).writeFileSync(process.env.DT_SHOT, `<html><head><style>.h-full{height:100%}body{margin:0;background:#1a1a1a;--ui-text-primary:#eee;--ui-text-secondary:#bbb;--ui-text-tertiary:#888;--ui-stroke-secondary:#333;--ui-accent:#6b8afd;--ui-bg-editor:#1a1a1a;--ui-green:#3fb950;--ui-yellow:#e3a008;font:13px system-ui;--window-controls-right:140px}${mod.internals.css}</style></head><body style='height:800px'>${html}</body></html>`)
    console.log(`ok   ${view}${selected ? ' + panel ' + selected + ' ' + mode : ''} (${html.length} chars)`)
  } catch (err) {
    failures += 1
    console.log(`FAIL ${view} ${selected || ''} ${mode}: ${err.stack.split('\n').slice(0, 3).join(' | ')}`)
  }
}
process.exit(failures ? 1 : 0)
