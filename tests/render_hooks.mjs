// Resolves react to a real install, and @hermes/plugin-sdk to render_sdk.mjs.
let base = ''
export async function initialize(data) {
  base = data.modules
}
export async function resolve(specifier, context, next) {
  if (specifier === '@hermes/plugin-sdk') return { url: new URL('./render_sdk.mjs', import.meta.url).href, shortCircuit: true }
  if (specifier === 'react') return { url: base + 'react/index.js', shortCircuit: true }
  if (specifier === 'react/jsx-runtime') return { url: base + 'react/jsx-runtime.js', shortCircuit: true }
  return next(specifier, context)
}
