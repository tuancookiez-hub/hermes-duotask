import { readFileSync } from 'node:fs'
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
  plan: { title: 'Ship it', goal: 'You want it shipped', needs: true, ask: { question: 'Should I plan a first version of the idle RPG?', why: 'It ranks first; the list is in the App ideas doc.', yes: 'Plan it', no: 'Not yet' }, summary: 'Built.', line: 'Ready.', steps: [{ name: 'Build', done: true }, { name: 'Ship', done: false }] },
  ...extra
})
const DATA = {
  sources: { ok: true, sources: [{ key: 'claude-code', label: 'Claude Code', where: '~/.claude/projects', recent: 28 }], on: [], asked: [] },
  tasks: { ok: true, tasks: [task('cc:x1', 'review', { rank: 1, rank_why: 'Apple is waiting on you', source: 'claude-code', project: 'MapLocal', resume: 'claude --resume x1', title: 'App route decision handoff' }), task('a', 'needs_input', { plan: { title: 'LONG Research and compare every cheap static hosting provider for the Ponpon Maps marketing site including pricing tiers', goal: 'You want it shipped', summary: 'A very long summary '.repeat(12), line: 'Your comparison table is ready with eleven providers, prices and limits, and one recommendation for you to approve.', steps: [{ name: 'Build', done: true }, { name: 'Ship', done: false }] }, files: ['C:/out/a-very-long-file-name-for-the-hosting-comparison-final-v3.xlsx', 'C:/out/b.png', 'C:/out/c.pdf', 'C:/out/d.zip'] }), task('w', 'working'), task('b', 'review', { plan: null, plan_fresh: false }), task('c', 'waiting'), task('s', 'stopped'), task('d', 'done')], days: {}, proposals: [{ pid: 'p1', task: 'a', kind: 'followup', message: 'Send the email', needs_ok: true, state: 'pending' }] },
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
// DT_DEMO=1: made-up but realistic tasks, used for the README and catalog screenshots.
const step = (name, done) => ({ name, done })
const demo = (id, status, title, extra) => task(id, status, { title, revision: '9:1', message_count: 9, files: [], cwd: 'D:/projects/site', ...extra })
const DEMO = {
  tasks: { ok: true, days: {}, proposals: [{ pid: 'p1', task: 'm', kind: 'followup', message: 'Send the three fixes to the hosting provider and ask them to purge the cache.', reason: 'The fixes are ready and the site still serves the old page.', needs_ok: true, state: 'pending' }], tasks: [
    demo('a', 'needs_input', '', { updated_at: now - 1020, plan: { title: 'Choose the first small app to ship', goal: 'You want several small apps out, keeping the ones that earn.', summary: 'Three ideas are compared on build time, store review risk and first-month earnings. The daily puzzle comes out ahead.', line: 'Should I plan the daily puzzle as the first app?', steps: [step('Collect app ideas', true), step('Compare build time and earnings', true), step('Pick the first app', false), step('Draft a build plan', false)] }, last_reply: "I'd ship the **daily puzzle** first.\n\n- **Daily puzzle:** 1 to 3 weeks, the quickest way to test the whole route to the store.\n- **Walk-to-reveal map game:** 4 to 6 weeks; background location gets a close review.\n- **Bill splitter:** I'd drop it, free apps already do it well.\n\nShould I plan the daily puzzle?" }),
    demo('w', 'working', '', { updated_at: now - 40, activity: 'Running the test suite (2m elapsed)', plan: { title: 'Fix the Android build after the SDK update', goal: 'You want the app building again.', summary: 'Gradle and the SDK were bumped; the build is being re-run.', line: '', steps: [step('Bump the SDK', true), step('Fix the Gradle config', true), step('Run the tests', false)] } }),
    demo('r', 'review', '', { updated_at: now - 7200, files: ['D:/projects/site/notes/app-ideas.docx'], plan: { title: 'Rework app ideas for a worldwide audience', goal: 'You want ideas that earn in any country.', summary: 'The ideas doc now targets English speakers worldwide; an idle RPG ranks first.', line: 'The App ideas doc is updated and ready for you to read.', steps: [step('Re-rank the ideas', true), step('Update the doc', true)] } }),
    demo('m', 'review', '', { updated_at: now - 39600, plan: { title: 'Fix the pages Google is skipping', goal: 'You want every real page of the site indexed.', summary: 'Your four real pages point to themselves correctly. The flags come from copies like www, and the site has no sitemap.', line: 'Four small fixes are written up for you to apply.', steps: [step('Check each page canonical tag', true), step('Find why copies are flagged', true), step('Write up the fixes for you to apply', true)] }, last_reply: "None of your real pages has a broken canonical tag. Google is skipping the **copies**, which is correct.\n\n**Fixes for you to apply:**\n\n1. Add a real `sitemap.xml`.\n2. Add `Sitemap:` to robots.txt.\n3. Return a real 404 for unknown addresses.\n4. Redirect www to the bare domain." }),
    demo('c', 'waiting', '', { updated_at: now - 39000, waiting_on: 'Apple Developer Support', plan: { title: 'Get the developer enrollment moving', goal: 'You want to publish under your company name.', summary: 'The enrollment question was sent on the case thread.', line: '', steps: [step('Write to support', true), step('Wait for their answer', false)] } }),
    demo('d', 'done', '', { updated_at: now - 50000, plan: { title: 'Check both inboxes for anything urgent', steps: [] } })
  ] },
  feed: { ok: true, items: [
    { kind: 'duo', id: 'b1', at: now - 4 * 3600, text: "**Your brief.** Here's what matters:\n\n**Needs you**\n- [Choose the first small app to ship](#duotask:a): pick one of three ideas.\n\n**Ready for review**\n- [Fix the pages Google is skipping](#duotask:m): four fixes written up.\n\n**Do next:** answer the app question; the build plan starts as soon as you do.", files: [] },
    { kind: 'me', id: 'u1', at: now - 3.9 * 3600, text: "What's still going?" },
    { kind: 'duo', id: 'b2', at: now - 3.9 * 3600 + 20, text: 'One task is working: the Android build is re-running its tests. Developer enrollment is waiting on Apple Developer Support.', files: [] },
    { kind: 'me', id: 'u2', at: now - 2.2 * 3600, text: 'Rework the app ideas doc for a worldwide audience.' },
    { kind: 'duo', id: 'b3', at: now - 2.2 * 3600 + 15, text: "On it. I've started it as its own task.", files: [] },
    { kind: 'started', id: 's1', at: now - 2.2 * 3600 + 20, task: 'r', title: '' },
    { kind: 'me', id: 'u3', at: now - 1100, text: 'Anything new?' },
    { kind: 'duo', id: 'b4', at: now - 1080, text: "[Rework app ideas for a worldwide audience](#duotask:r) is ready for review: the doc now targets English speakers everywhere, and an idle RPG ranks first.\n\n[Choose the first small app to ship](#duotask:a) needs you: it recommends the daily puzzle and asks whether to plan it.", files: ['D:/projects/site/notes/app-ideas.docx'] }
  ] },
  task: { steps: [{ role: 'user', text: 'Which small app should I ship first?' }, { role: 'assistant', text: "I'd ship the daily puzzle first. Should I plan it?" }] },
  files: { ok: true, files: [{ path: 'D:/projects/site/notes/app-ideas.docx', task: 'r', title: '', at: now - 7200 }] }
}

export function useQuery({ queryKey }) {
  const real = process.env.DT_DATA ? JSON.parse(readFileSync(process.env.DT_DATA, 'utf8')) : null
  return { data: (real || (process.env.DT_DEMO ? DEMO : DATA))[queryKey[1]], isLoading: false, error: null }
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
// A tiny markdown renderer, only for screenshots (the app uses its own).
function inline(t) {
  return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code style="font-family:monospace;padding:1px 4px;border-radius:4px;background:rgba(255,255,255,.07)">$1</code>').replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" style="color:var(--ui-accent);text-decoration:none">$1</a>')
}
function md(text) {
  const out = []
  let list = null
  for (const line of String(text).split('\n')) {
    const item = line.match(/^\s*(?:[-*]|\d+\.)\s+(.*)$/)
    if (item) { (list ||= []).push(`<li style="margin:3px 0">${inline(item[1])}</li>`); continue }
    if (list) { out.push(`<ul style="margin:6px 0;padding-left:20px;list-style:disc">${list.join('')}</ul>`); list = null }
    if (line.trim()) out.push(`<p style="margin:0 0 8px">${inline(line)}</p>`)
  }
  if (list) out.push(`<ul style="margin:6px 0;padding-left:20px;list-style:disc">${list.join('')}</ul>`)
  return out.join('')
}
export const MessageTextContent = ({ text }) => React.createElement('div', { dangerouslySetInnerHTML: { __html: md(text) } })
export const ROUTES_AREA = 'routes'
export const SIDEBAR_NAV_AREA = 'sidebar.nav'
export const PALETTE_AREA = 'palette'
