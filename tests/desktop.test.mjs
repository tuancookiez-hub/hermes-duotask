// Run from the repo root: node --test tests/desktop.test.mjs
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'

register('./desktop_stubs.mjs', import.meta.url)
const { app } = await import('./desktop_sdk_stub.mjs')
const mod = await import('../desktop/plugin.js')
const { statusOf, lineOf, titleOf, parseCard, firstSentence, fileKind } = mod.internals

const live = (extra = {}) => ({ ai: {}, pending: {}, busy: {}, working: {}, ...extra })
const task = (extra = {}) => ({ id: 'a', state: 'review', revision: '4:1', message_count: 4, last_reply: 'All done. Tests pass.', ...extra })

test('a done mark beats every live signal', () => {
  assert.equal(statusOf(task({ done: true }), live({ busy: { a: true }, pending: { a: 'approval' } })), 'done')
})

test('live busy and a waiting approval beat the stored transcript', () => {
  assert.equal(statusOf(task(), live({ busy: { a: true } })), 'working')
  assert.equal(statusOf(task(), live({ working: { a: true } })), 'working')
  assert.equal(statusOf(task(), live({ pending: { a: 'clarify' } })), 'needs_input')
})

test('the AI card decides needs-input only for the revision it read', () => {
  assert.equal(statusOf(task(), live({ ai: { a: { rev: '4:1', needs: true } } })), 'needs_input')
  assert.equal(statusOf(task(), live({ ai: { a: { rev: 'old', needs: true } } })), 'review')
  assert.equal(statusOf(task({ state: 'stopped' }), live({ ai: { a: { rev: '4:1', needs: true } } })), 'stopped')
})

test('rows read well without AI', () => {
  assert.equal(titleOf(task({ title: '' , first_ask: 'Please plan the launch of the new site.' }), null), 'Please plan the launch of the new site.')
  assert.equal(lineOf(task({ last_reply: '## Done\n\nThe **site** is live now. More text follows here.' }), 'review', null), 'Done The site is live now.')
  assert.equal(lineOf(task({ activity: 'terminal command running' }), 'working', null), 'terminal command running')
  assert.equal(lineOf(task({ last_reply: 'Plan written.\n\nShould I start on the build now?' }), 'needs_input', null), 'Should I start on the build now?')
})

test('model replies become cards, and junk does not', () => {
  assert.deepEqual(parseCard('```json\n{"title":"Plan the launch.","needs":false,"line":"Your plan is ready.","summary":"A launch plan."}\n```'), {
    title: 'Plan the launch',
    needs: false,
    line: 'Your plan is ready.',
    summary: 'A launch plan.'
  })
  assert.equal(parseCard('sorry, no'), null)
  assert.equal(parseCard('{"title": '), null)
})

test('helpers', () => {
  assert.equal(firstSentence('Short.'), 'Short.')
  assert.equal(fileKind('C:/x/deck.pptx'), 'Slides')
  assert.equal(fileKind('/tmp/a.PNG'), 'Image')
})

test('registers a page, a rail button and a palette command', () => {
  const regs = []
  const ctx = {
    storage: { get: (_k, f) => f, set: () => {} },
    onEvent: (type, fn) => { app.events[type] = fn },
    registerMany: (list) => regs.push(...list),
    rest: async () => ({ ok: true })
  }
  mod.default.register(ctx)
  assert.deepEqual(regs.map((r) => r.area).sort(), ['palette', 'routes', 'sidebar.nav'])
  assert.equal(regs.find((r) => r.area === 'sidebar.nav').data.path, '/duotask')
  for (const name of ['approval.request', 'clarify.request', 'message.start', 'message.delta', 'message.complete', 'plugin.duotask.changed']) {
    assert.equal(typeof app.events[name], 'function', name)
  }
})
