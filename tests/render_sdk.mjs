// A small @hermes/plugin-sdk for render_check: real atoms, canned query data, plain components.
import * as React from 'react'

export function atom(value) {
  const listeners = new Set()
  return { get: () => value, set: (v) => { value = v; listeners.forEach((fn) => fn(v)) }, listen: (fn) => (listeners.add(fn), () => listeners.delete(fn)) }
}
export const useValue = (a) => a.get()

const now = Date.now() / 1000
const task = (id, status, extra = {}) => ({
  id, title: 'Chat ' + id, status, state: status, revision: '2:1', message_count: 2, updated_at: now - 3600, activity: '',
  first_ask: 'Do the thing', last_ask: 'Do the thing', last_reply: 'Done it.\n\nShould I ship?\nMEDIA:C:/out/a.zip', asks: ['Do the thing'],
  files: ['C:/out/a.zip'], cwd: 'E:/proj', plan_fresh: true, waiting_on: status === 'waiting' ? 'Apple' : '',
  plan: { title: 'Ship it', goal: 'You want it shipped', summary: 'Built.', line: 'Ready.', steps: [{ name: 'Build', done: true }, { name: 'Ship', done: false }] },
  ...extra
})
const DATA = {
  tasks: { ok: true, tasks: [task('a', 'needs_input', { plan: { title: 'LONG Research and compare every cheap static hosting provider for the Ponpon Maps marketing site including pricing tiers', goal: 'You want it shipped', summary: 'A very long summary '.repeat(12), line: 'Your comparison table is ready with eleven providers, prices and limits, and one recommendation for you to approve.', steps: [{ name: 'Build', done: true }, { name: 'Ship', done: false }] }, files: ['C:/out/a-very-long-file-name-for-the-hosting-comparison-final-v3.xlsx', 'C:/out/b.png', 'C:/out/c.pdf', 'C:/out/d.zip'] }), task('w', 'working'), task('b', 'review', { plan: null, plan_fresh: false }), task('c', 'waiting'), task('s', 'stopped'), task('d', 'done')], days: {}, proposals: [{ pid: 'p1', task: 'a', kind: 'followup', message: 'Send the email', needs_ok: true, state: 'pending' }] },
  feed: { ok: true, items: [
    { kind: 'started', id: 's1', at: now - 7200, task: 'a', title: 'Chat a', cwd: 'E:/proj' },
    { kind: 'me', id: 'm1', at: now - 7000, text: 'what is on?' },
    { kind: 'duo', id: 'm2', at: now - 6990, text: 'See [Ship it](#duotask:a).', files: [] },
    { kind: 'update', id: 'm3', at: now - 6000, task: 'a', title: 'Chat a', text: 'Built.', files: ['C:/out/a.zip'] },
    { kind: 'followup', id: 'p0', at: now - 5000, task: 'a', text: 'Retry', auto: true }
  ] },
  task: { steps: [{ role: 'user', text: 'Do the thing' }, { role: 'assistant', text: 'Done it.' }] },
  files: { ok: true, files: [{ path: 'C:/out/a.zip', task: 'a', title: 'Chat a', at: now }] }
}
export function useQuery({ queryKey }) {
  return { data: DATA[queryKey[1]], isLoading: false, error: null }
}
export const queryClient = { invalidateQueries() {}, setQueriesData() {}, getQueryData: () => undefined }

export const host = {
  state: { viewport: atom({ width: 1600, narrow: false }), focusedSessionId: atom(null) },
  notify() {}, notifyError() {}, navigate() {}, openSession: async () => {}, request: async () => ({})
}
const plain = (tag) => (props) => React.createElement(tag, null, props.children)
export const Codicon = ({ name }) => React.createElement('i', { className: 'codicon codicon-' + name })
export const Tip = plain('span')
export const Switch = () => React.createElement('input', { type: 'checkbox' })
export const GlyphSpinner = () => React.createElement('i', null, '…')
export const MessageTextContent = ({ text }) => React.createElement('div', null, text)
export const ROUTES_AREA = 'routes'
export const SIDEBAR_NAV_AREA = 'sidebar.nav'
export const PALETTE_AREA = 'palette'
