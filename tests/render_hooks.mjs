// Resolves react through small ESM shims over a real install, and @hermes/plugin-sdk to render_sdk.mjs.
// The shims require() the CommonJS builds, because importing them as ESM leaves jsx undefined on some Node versions.
let base = ''
export async function initialize(data) {
  base = data.modules
}
const SHIMS = { react: 'react/index.js', 'react/jsx-runtime': 'react/jsx-runtime.js', 'react-dom/server': 'react-dom/server.node.js' }
export async function resolve(specifier, context, next) {
  if (specifier === '@hermes/plugin-sdk') return { url: new URL('./render_sdk.mjs', import.meta.url).href, shortCircuit: true }
  if (SHIMS[specifier]) return { url: 'duotask-shim:' + specifier, shortCircuit: true }
  return next(specifier, context)
}
export async function load(url, context, next) {
  if (!url.startsWith('duotask-shim:')) return next(url, context)
  const target = base + SHIMS[url.slice('duotask-shim:'.length)]
  const source = `import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
const mod = createRequire(${JSON.stringify(target)})(fileURLToPath(${JSON.stringify(target)}))
export default mod
export const { ${'${names}'} } = mod`
  return { format: 'module', shortCircuit: true, source: source.replace('${names}', NAMES[url.slice('duotask-shim:'.length)]) }
}
const NAMES = {
  react: 'createElement, Fragment, useState, useEffect, useRef, useMemo, useCallback, useContext, createContext, forwardRef, memo, Children',
  'react/jsx-runtime': 'jsx, jsxs, Fragment',
  'react-dom/server': 'renderToString'
}
