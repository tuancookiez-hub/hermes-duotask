// Run from the repo root: node --test tests/desktop.test.mjs
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'

register('./desktop_stubs.mjs', import.meta.url)
const { app } = await import('./desktop_sdk_stub.mjs')
const mod = await import('../desktop/plugin.js')
const { excerpt, quoted, statusOf, rowOf, parseCard, firstSentence, fileKind, groupFeed, briefDue, todayKey, bodyOf, groupsOf, projectOf, chipMatch, isFolded } = mod.internals

const live = (extra = {}) => ({ live: {}, pending: {}, ...extra })
const task = (extra = {}) => ({ id: 'a', state: 'review', status: 'review', revision: '4:1', message_count: 4, last_reply: 'All done. Tests pass.', asks: [], ...extra })

test('done beats every live signal; live beats the transcript', () => {
  assert.equal(statusOf(task({ status: 'done' }), live({ live: { a: 'working' } })), 'done')
  assert.equal(statusOf(task(), live({ live: { a: 'streaming' } })), 'working')
  assert.equal(statusOf(task(), live({ live: { a: 'waiting' } })), 'needs_input')
  assert.equal(statusOf(task(), live({ pending: { a: 'clarify' } })), 'needs_input')
  assert.equal(statusOf(task({ status: 'waiting' }), live({ live: { a: 'idle' } })), 'waiting')
})

test('cards prefer your edits, then the plan, then the chat', () => {
  const plan = { title: 'Ship the site', steps: [{ name: 'Build', done: true }, { name: 'Deploy', done: false }], line: 'Ready to deploy.', summary: 's' }
  assert.equal(rowOf(task({ title: 'chat', plan, plan_fresh: true }), live()).title, 'Ship the site')
  assert.equal(rowOf(task({ title: 'chat', plan, plan_fresh: true, edit: { title: 'Mine' } }), live()).title, 'Mine')
  const row = rowOf(task({ plan, plan_fresh: true }), live())
  assert.equal(row.card.next, 'Deploy')
  assert.equal(row.line, 'Ready to deploy.')
  assert.equal(rowOf(task({ status: 'waiting', waiting_on: 'Apple' }), live()).line, 'Waiting on Apple')
  assert.equal(rowOf(task({ title: '', first_ask: 'Please plan the launch of the new site.' }), live()).title, 'Please plan the launch of the new site.')
})

test('model replies become cards, and junk does not', () => {
  const card = parseCard('```json\n{"title":"Plan the launch.","needs":false,"steps":[{"name":"Draft","done":true}]}\n```')
  assert.equal(card.title, 'Plan the launch')
  assert.equal(card.steps[0].name, 'Draft')
  assert.equal(parseCard('sorry, no'), null)
  assert.equal(parseCard('{"needs": true}'), null)
})

test('the feed groups runs of one task under one header, with time separators', () => {
  const t0 = new Date(2026, 11, 13, 9, 0).getTime() / 1000
  const blocks = groupFeed([
    { kind: 'me', id: '1', at: t0, text: 'hi' },
    { kind: 'update', id: '2', at: t0 + 60, task: 'a', title: 'A', text: 'x' },
    { kind: 'update', id: '3', at: t0 + 120, task: 'a', title: 'A', text: 'y' },
    { kind: 'update', id: '4', at: t0 + 180, task: 'b', title: 'B', text: 'z' },
    { kind: 'duo', id: '5', at: t0 + 4 * 3600, text: 'later' }
  ])
  assert.deepEqual(blocks.map((b) => b.kind), ['sep', 'me', 'thread', 'thread', 'sep', 'duo'])
  assert.equal(blocks[2].items.length, 2)
})

test('the brief is due once a day, after its time', () => {
  const at9 = new Date(2026, 11, 13, 9, 0)
  const at7 = new Date(2026, 11, 13, 7, 59)
  assert.equal(briefDue('08:00', '', at9), true)
  assert.equal(briefDue('08:00', '', at7), false)
  assert.equal(briefDue('08:00', todayKey(at9), at9), false)
  assert.equal(todayKey(at9), '2026-12-13')
})

test('groups: Important, Ready for review, Resolved; status, project and agent grouping; hidden statuses', () => {
  const rows = [['review', 5], ['needs_input', 1], ['done', 9], ['working', 2], ['waiting', 8]].map(([status, at], i) => ({ status, title: 't' + i, line: '', task: { title: '', updated_at: at, cwd: i % 2 ? 'F:\\MapLocal' : 'C:\\Users\\me' } }))
  const names = (groups) => groups.map(([name, , list]) => `${name}:${list.map((r) => r.status).join(',')}`)
  assert.deepEqual(names(groupsOf(rows, { sort: 'priority' })), ['important:needs_input,working,waiting', 'review:review', 'done:done'])
  assert.deepEqual(names(groupsOf(rows, { sort: 'recent' })), ['important:waiting,working,needs_input', 'review:review', 'done:done'])
  assert.deepEqual(names(groupsOf(rows, { hidden: ['waiting', 'done'] })), ['important:needs_input,working', 'review:review', 'done:'])
  assert.equal(groupsOf(rows, { sort: 'status' }).length, 8)
  assert.deepEqual(names(groupsOf(rows, { group: 'project' })), ['project:MapLocal:needs_input,working', 'project:Other:review,waiting', 'done:done'])
  assert.deepEqual(names(groupsOf(rows, { chips: ['st:needs', 'st:working'] })), ['important:needs_input,working', 'review:', 'done:'])
  assert.deepEqual(names(groupsOf(rows, { words: 'maplocal needs' })), ['important:needs_input', 'review:', 'done:'])
  assert.equal(projectOf(rows[0]), 'Other')
  assert.equal(chipMatch(['pr:MapLocal'])(rows[1]), true)
  assert.equal(isFolded('review', {}), true)
  assert.equal(isFolded('review', { review: false }), false)
})

test('review rings sit near full; other progress follows the plan steps', () => {
  const plan = { title: 'x', steps: [{ name: 'a', done: true }, { name: 'b', done: false }] }
  assert.equal(rowOf(task({ plan, plan_fresh: true }), live()).progress, 0.85)
  assert.equal(rowOf(task({ status: 'needs_input', plan, plan_fresh: true }), live()).progress, 0.5)
})

test('helpers', () => {
  assert.equal(firstSentence('Short.'), 'Short.')
  assert.equal(fileKind('C:/x/deck.pptx'), 'Slides')
  assert.equal(bodyOf('Here.\nMEDIA:C:/a.png'), 'Here.')
})

test('registers a page, a rail button, palette commands, events and the brief timer', () => {
  const regs = []
  const timers = []
  const ctx = {
    storage: { get: (_k, f) => f, set: () => {} },
    onEvent: (type, fn) => { app.events[type] = fn },
    registerMany: (list) => regs.push(...list),
    setTimeout: (fn, ms) => timers.push(ms),
    setInterval: (fn, ms) => timers.push(ms),
    rest: async () => ({ ok: true })
  }
  mod.default.register(ctx)
  assert.deepEqual(regs.map((r) => r.area).sort(), ['palette', 'palette', 'routes', 'sidebar.nav'])
  assert.deepEqual(timers, [1500, 2200, 5000, 60000])
  for (const name of ['approval.request', 'clarify.request', 'message.start', 'message.delta', 'message.complete', 'plugin.duotask.changed']) {
    assert.equal(typeof app.events[name], 'function', name)
  }
})

test('a dropped task sits in its own section, not in Important, and is not ranked', () => {
  const mk = (id, status, rank) => ({ status, title: id, line: '', task: { title: id, updated_at: 1, message_count: 3, rank } })
  const rows = [mk('a', 'needs_input', 1), mk('b', 'dropped', null), mk('c', 'done', null)]
  const g = groupsOf(rows, { sort: 'priority' })
  assert.deepEqual(g.map(([n, , l]) => `${n}:${l.map((r) => r.task.title).join()}`), ['important:a', 'review:', 'dropped:b', 'done:c'])
  assert.equal(isFolded('dropped', {}), true)
})

test('replying quotes the earlier message as markdown; excerpt is flat and short', () => {
  const target = { who: 'DuoTask', text: '**Needs you**\n- [Fix the sitemap](#duotask:x): add it\nMEDIA:C:/out/a.zip' }
  const out = quoted('which one first?', target)
  assert.match(out, /^> Needs you - Fix the sitemap: add it/)
  assert.match(out, /\n> — DuoTask, earlier\n\nwhich one first\?$/)
  assert.ok(!out.includes('MEDIA'))
  assert.equal(quoted('plain', null), 'plain')
  assert.ok(excerpt('x'.repeat(400), 50).length <= 50 && excerpt('x'.repeat(400), 50).endsWith('…'))
})
