// Stand-ins for @hermes/plugin-sdk, react and react/jsx-runtime. Tests read and set `app`.
export const app = { requests: [], registered: [], events: {}, notes: [] }

const store = (value) => {
  const listeners = new Set()
  return { get: () => value, set: (next) => { value = next; listeners.forEach((fn) => fn(value)) }, listen: (fn) => (listeners.add(fn), () => listeners.delete(fn)) }
}
export const atom = store

export const host = {
  state: { busyBySession: store({}), viewport: store({ width: 1400, narrow: false }), focusedSessionId: store('s1') },
  notify: (note) => app.notes.push(note),
  notifyError: (err, message) => app.notes.push({ kind: 'error', message }),
  navigate: () => {},
  openSession: async () => {},
  request: async (method, params) => {
    app.requests.push({ method, params })
    if (method === 'llm.oneshot') return { text: app.reply ?? '{}' }
    if (method === 'session.resume') return { session_id: 'rt-' + params.session_id }
    if (method === 'session.create') return { session_id: 'new-1' }
    return {}
  },
  composer: { submit: () => false }
}

export const queryClient = { invalidateQueries: () => {}, setQueriesData: () => {}, getQueryData: () => undefined }
export const useQuery = () => ({ data: undefined, isLoading: false })
export const jsx = (type, props) => ({ type, props })
export const jsxs = jsx
export const Fragment = 'fragment'
export const useState = (value) => [value, () => {}]
export const useRef = (value) => ({ current: value })
export const useEffect = () => {}
export const useMemo = (fn) => fn()
export const memo = (component) => component
export const useValue = (a) => a.get()
export const ROUTES_AREA = 'routes'
export const SIDEBAR_NAV_AREA = 'sidebar.nav'
export const PALETTE_AREA = 'palette'
export const Codicon = 'icon'
export const Tip = 'tip'
export const Switch = 'switch'
export const GlyphSpinner = 'spinner'
export const MessageTextContent = 'markdown'
