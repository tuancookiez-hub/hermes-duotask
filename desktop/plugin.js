/**
 * DuoTask — Desktop plugin
 *
 * DuoTask: do your task, together. A task companion for Hermes Desktop.
 *
 * - Everything: your one long-running conversation with DuoTask (started by a morning
 *   brief), with small lines for the tasks it started and the follow-ups it sent. Other chats' replies
 *   stay in their tasks.
 * - Tasks: each recent chat as a task with a status (Working, Needs input, Ready for review, Waiting on
 *   someone, Stopped, Snoozed, Done) and a plan card (goal, steps, what it waits on). A side panel shows
 *   the task as an Overview or as its Chat, with Reply to task and Mark as done.
 * - Sessions: the chats running now.
 *
 * Reads the package's backend (/api/plugins/duotask, read-only over state.db) and session.active_list.
 * Writes: DuoTask's own state through the backend; ordinary chat messages (session.create, session.resume,
 * prompt.submit) only when you press Send, at the morning brief, for new tasks the DuoTask chat starts,
 * and for follow-ups (safe ones by themselves when allowed; anything that acts outside Hermes waits for
 * your Do it). Plan cards are optional llm.oneshot calls, one per changed chat.
 *
 * Authoring rules: no JSX (the file loads uncompiled); import only @hermes/plugin-sdk, react and
 * react/jsx-runtime; colours come from theme variables.
 */

import { jsx, jsxs, Fragment } from 'react/jsx-runtime'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  host,
  useValue,
  atom,
  useQuery,
  queryClient,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  PALETTE_AREA,
  Codicon,
  Tip,
  Switch,
  GlyphSpinner,
  MessageTextContent
} from '@hermes/plugin-sdk'

const ID = 'duotask'
const ROUTE = '/duotask'
const KEY = ['duotask']
const PLAN_LIMIT = 24
const PLAN_PARALLEL = 2
const TITLE = 'DuoTask'

const LABEL = {
  working: 'Working',
  needs_input: 'Needs input',
  review: 'Ready for review',
  waiting: 'Waiting',
  stopped: 'Stopped',
  snoozed: 'Snoozed',
  dropped: 'Dropped',
  done: 'Done'
}

const SECTIONS = [
  ['needs_input', 'Needs you'],
  ['working', 'Working'],
  ['review', 'Ready for review'],
  ['waiting', 'Waiting on someone'],
  ['stopped', 'Stopped'],
  ['snoozed', 'Snoozed'],
  ['dropped', 'Dropped']
]


let ctx = null

/* ─── State ──────────────────────────────────────────────────────────────── */

const $settings = atom({ ai: true, days: 7, notify: true, brief: false, briefProfile: '', briefAt: '08:00', follow: false, inbox: false, sort: 'priority', group: 'none', hidden: [], chips: [], folded: {} })
const $view = atom('tasks') // 'everything' | 'tasks'
const $selected = atom(null) // stored task id shown in the side panel
const $mode = atom('overview') // 'overview' | 'chat'
const $tab = atom('all')
const $query = atom('')
const $reply = atom(null) // the feed message a reply quotes: { id, who, text }
const $feedDays = atom(3)
const $pending = atom({}) // stored id → 'approval' | 'clarify'
const $live = atom({}) // stored id → live status from session.active_list or events
const $alias = atom({}) // runtime id → stored id
const $stream = atom({}) // stored id → text streamed this turn
const $planning = atom({}) // stored id → true while its plan card is being written
const $tried = atom({}) // stored id → revision a plan was attempted for

function load() {
  try {
    $settings.set({ ...$settings.get(), ...(ctx.storage.get('settings', {}) || {}) })
  } catch {
    // Defaults are fine.
  }
}

let resync = null

function saveSettings(change) {
  const next = { ...$settings.get(), ...change }
  $settings.set(next)
  if (['brief', 'briefAt', 'inbox'].some((key) => key in change)) {
    clearTimeout(resync)
    resync = setTimeout(syncRoutine, 1500) // the time box changes on every keystroke
  }
  try {
    ctx.storage.set('settings', next)
  } catch {
    // Storage is a convenience.
  }
}

/** One key of a map atom. Re-renders only when that key changes, not when any chat streams. */
function useKey(store, id) {
  const [value, setValue] = useState(() => (id ? store.get()[id] : undefined))
  useEffect(() => {
    setValue(id ? store.get()[id] : undefined)
    if (!id) return undefined
    const watch = store.listen || store.subscribe
    return watch.call(store, (next) => setValue(next?.[id]))
  }, [store, id])
  return value
}

const put = (store, id, value) => {
  const next = { ...store.get() }
  if (value === undefined) delete next[id]
  else next[id] = value
  store.set(next)
}

const stored = (runtime) => $alias.get()[runtime] || runtime

/* ─── Data ───────────────────────────────────────────────────────────────── */

const unwrap = (r) => (r && typeof r === 'object' && 'result' in r && !('ok' in r) ? r.result : r)

async function rest(path, opts) {
  const result = await ctx.rest(path, { timeoutMs: 15000, ...opts })
  if (!result || !result.ok) throw new Error(result?.error || 'DuoTask backend is not loaded yet.')
  ;[...(result.tasks || []), result.task].forEach((t) => t?.id && owners.set(t.id, t.agent || HOME))
  return result
}

/* The list covers every Hermes agent. Chats DuoTask makes belong to the main one; a chat from another
 * agent has to be resumed and opened in that agent. */
const HOME = 'default'
const owners = new Map()
const agentOf = (id) => owners.get(id) || HOME

async function readLive() {
  try {
    const list = unwrap(await host.request('session.active_list', {}))
    const live = {}
    const alias = { ...$alias.get() }
    ;(list?.sessions || []).forEach((s) => {
      const key = s.session_key || s.id
      alias[s.id] = key
      live[key] = s.status
    })
    $alias.set(alias)
    $live.set(live)
  } catch {
    // Older gateways: events still drive the live state.
  }
}

async function fetchTasks(days) {
  await readLive()
  return rest(`/tasks?days=${days}&limit=80`)
}

const fetchTask = async (id) => (await rest(`/task?id=${encodeURIComponent(id)}`)).task
const fetchFeed = (days) => rest(`/feed?days=${days}&limit=220`)

const refresh = () => queryClient.invalidateQueries({ queryKey: KEY })

/* ─── Text helpers ───────────────────────────────────────────────────────── */

function firstSentence(text) {
  const plain = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^MEDIA:.*$/gm, ' ')
    .replace(/[#*_`>|]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  const match = plain.match(/^(.{20,220}?[.!?])(\s|$)/)
  return match ? match[1] : plain.slice(0, 200)
}

function ago(seconds) {
  const s = Math.max(0, Date.now() / 1000 - (seconds || 0))
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

const agoLong = (seconds) => (ago(seconds) === 'now' ? 'just now' : `${ago(seconds)} ago`)

function clock(seconds) {
  return new Date(seconds * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

function dayLabel(seconds) {
  const d = new Date(seconds * 1000)
  const today = new Date()
  const yesterday = new Date(Date.now() - 86400000)
  if (d.toDateString() === today.toDateString()) return 'Today'
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday'
  return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })
}

function todayKey(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function briefDue(at, last, date = new Date()) {
  const [h, m] = String(at || '08:00').split(':').map((n) => parseInt(n, 10) || 0)
  return last !== todayKey(date) && date.getHours() * 60 + date.getMinutes() >= h * 60 + m
}

const fileName = (path) => String(path).split(/[\\/]/).pop() || String(path)

function fileKind(path) {
  const ext = (fileName(path).split('.').pop() || '').toLowerCase()
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) return 'Image'
  if (['mp4', 'webm', 'mov'].includes(ext)) return 'Video'
  if (['mp3', 'wav', 'ogg', 'm4a'].includes(ext)) return 'Audio'
  if (['html', 'htm'].includes(ext)) return 'Page'
  if (['pdf', 'md', 'docx', 'txt'].includes(ext)) return 'Document'
  if (['xlsx', 'csv'].includes(ext)) return 'Spreadsheet'
  if (['pptx'].includes(ext)) return 'Slides'
  if (['zip', '7z', 'tar', 'gz'].includes(ext)) return 'Archive'
  return 'File'
}

/** Strip MEDIA lines from text shown in a bubble; the files show as cards instead. */
const NEXT = /<!--\s*next:([\s\S]*?)-->/i
const bodyOf = (text) => String(text || '').replace(/^\s*MEDIA:.*$/gm, '').replace(NEXT, '').trim()
/** Replies DuoTask suggests you might send next, from its hidden last line. */
const nextOf = (text) => (String(text || '').match(NEXT)?.[1] || '').split('|').map((t) => t.trim()).filter((t) => t && t.length < 60).slice(0, 3)
const NEXT_RULE = 'End every reply with one hidden last line exactly like <!-- next: Show the error | Read the feedback --> listing 1 to 3 short things I would likely say next (under 6 words each, written as me). The page shows them as buttons.'

/** One-line excerpt of a message, for the quote chip and the quoted text. */
const excerpt = (text, max = 160) => {
  const flat = bodyOf(text).replace(NEXT, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[#*`>_]/g, '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1).trimEnd() + '…' : flat
}
/** A reply quoting an earlier message; the quote travels as plain markdown so every chat shows it. */
const quoted = (text, target) => (target ? `> ${excerpt(target.text, 300)}\n> — ${target.who}, earlier\n\n${text}` : text)

/** The "Reply" affordance that appears on a message when you hover it (or right-click it). */
function ReplyButton({ item }) {
  const pick = (e) => {
    e.stopPropagation()
    e.preventDefault()
    $reply.set($reply.get()?.id === item.id ? null : { id: item.id, who: item.who, text: item.text })
  }
  return jsxs('button', {
    type: 'button',
    className: 'dt-replybtn',
    title: 'Reply to this message',
    'aria-label': 'Reply to this message',
    onClick: pick,
    children: [icon('reply'), jsx('span', { children: 'Reply' }, 't')]
  })
}

/** The message being replied to, shown above the message box. */
function ReplyChip() {
  const target = useValue($reply)
  if (!target) return null
  return jsxs('div', {
    className: 'dt-replychip',
    children: [
      jsx('span', { className: 'dt-replybar' }, 'b'),
      jsxs('span', { className: 'dt-replytext', children: [jsx('b', { children: `Replying to ${target.who}` }, 'w'), jsx('span', { children: excerpt(target.text, 140) }, 'e')] }, 't'),
      jsx('button', { type: 'button', className: 'dt-replyx', title: 'Cancel reply', 'aria-label': 'Cancel reply', onClick: () => $reply.set(null), children: icon('close') }, 'x')
    ]
  })
}

/* ─── Status and titles ──────────────────────────────────────────────────── */

function statusOf(task, live) {
  if (task.status === 'done') return 'done'
  const now = live.live[task.id]
  if (now === 'working' || now === 'streaming' || now === 'starting') return 'working'
  if (now === 'waiting' || live.pending[task.id]) return 'needs_input'
  return task.status || task.state
}

function cardOf(task) {
  const plan = task.plan || {}
  const edit = task.edit || {}
  const fresh = task.plan_fresh
  return {
    title: edit.title || plan.title || task.title || firstSentence(task.first_ask) || 'Untitled chat',
    summary: fresh ? plan.summary : plan.summary || '',
    goal: plan.goal || '',
    steps: plan.steps || [],
    next: edit.next_step || (plan.steps || []).find((s) => !s.done)?.name || '',
    note: edit.note || '',
    line: fresh && plan.line ? plan.line : ''
  }
}

function lineOf(task, status, card) {
  if (status === 'working') return task.activity || 'Working on it…'
  if (status === 'waiting' && task.waiting_on) return `Waiting on ${task.waiting_on}`
  if (card.line) return card.line
  if (status === 'needs_input') {
    const tail = bodyOf(task.last_reply).split('\n').filter(Boolean).pop() || ''
    return firstSentence(tail) || firstSentence(task.last_reply)
  }
  return firstSentence(task.last_reply) || (status === 'stopped' ? 'The last turn did not finish.' : '')
}

function rowOf(task, live) {
  const status = statusOf(task, live)
  const card = cardOf(task)
  const done = card.steps.filter((s) => s.done).length
  const progress = status === 'review' ? 0.85 : card.steps.length ? done / card.steps.length : null
  return { task, status, card, progress, title: card.title, line: lineOf(task, status, card) }
}

/* ─── Plan cards (AI) ────────────────────────────────────────────────────── */

const PLAN_PROMPT = `You turn one chat between a user and their AI agent into a task card for the user's shared to-do list.
Reply with JSON only, no code fences:
{"title": "...", "goal": "...", "summary": "...", "line": "...", "needs": false, "ask": null, "waiting": {"on": "nothing", "what": ""}, "steps": [{"name": "...", "done": true}]}
title: the task in plain words, 3 to 9 words, starting with a verb. No quotes, no full stop.
goal: one sentence on what the user wants out of this, starting "You want".
summary: one or two sentences on where it stands now.
line: one sentence of at most 22 words for the user: what is ready for them, or what the agent needs from them. Speak to the user.
needs: true only when the agent's latest reply asks the user a question or waits on a decision or action from them.
ask: when needs is true, the decision as a card: {"question": the question in at most 14 words, "why": one or two sentences of context from the chat, "yes": a 1 to 3 word button that answers yes in the chat's terms (e.g. "Plan it"), "no": a 1 to 3 word button for not now (e.g. "Not yet")}. Leave it out when needs is false.
waiting: who the task now waits on. "you" (the user), "other" (a named person, company or service: put the name in "what", e.g. "Apple Developer Support"), or "nothing".
steps: the work as 2 to 7 short steps in order, each a plain verb phrase of at most 9 words, one per real stage of the chat (merge small back-and-forth). Mark done the ones finished. Add at most two not-done next steps if the chat makes them clear.
Write in the language of the chat. Never invent facts that are not in the chat.`

const queue = []
let running = 0

function wantPlans(rows) {
  if (!$settings.get().ai) return
  const tried = $tried.get()
  rows
    // A card written before cards had a question gets one rewrite for a task that waits on you.
    .map((r) => ({ r, key: r.task.plan_fresh ? `${r.task.revision}:ask` : r.task.revision }))
    .filter(({ r }) => r.status !== 'working' && r.status !== 'done' && r.task.last_reply && (!r.task.plan_fresh || (r.status === 'needs_input' && !r.task.plan?.ask)))
    .filter(({ r, key }) => tried[r.task.id] !== key && !queue.some((q) => q.id === r.task.id))
    .slice(0, PLAN_LIMIT)
    .forEach(({ r, key }) => queue.push({ ...r.task, tryKey: key }))
  pump()
}

function pump() {
  while (running < PLAN_PARALLEL && queue.length) {
    const task = queue.shift()
    running += 1
    put($tried, task.id, task.tryKey || task.revision)
    put($planning, task.id, true)
    plan(task)
      .then((card) => (card ? rest('/plan', { method: 'POST', body: { id: task.id, rev: task.revision, plan: card } }) : null))
      .catch(() => null)
      .finally(() => {
        running -= 1
        put($planning, task.id, undefined)
        if (!queue.length) refresh()
        pump()
      })
  }
}

function parseCard(text) {
  const raw = String(text || '').replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const card = JSON.parse(raw.slice(start, end + 1))
    if (!card || typeof card !== 'object' || !card.title) return null
    return { ...card, title: String(card.title).replace(/[.。]\s*$/, '') }
  } catch {
    return null
  }
}

async function plan(task) {
  const asks = (task.asks || []).map((a, i) => `${i + 1}. ${a}`).join('\n')
  const input = [
    `Chat title: ${task.title || '(none)'}`,
    `The user's requests, oldest first:\n${asks || task.first_ask || '(none)'}`,
    `Agent's latest reply: ${String(task.last_reply || '').slice(-1800)}`
  ].join('\n\n')
  const result = unwrap(await host.request('llm.oneshot', { instructions: PLAN_PROMPT, input, max_tokens: 700, temperature: 0.2 }))
  return parseCard(result?.text)
}

/* ─── Sending ────────────────────────────────────────────────────────────── */

async function send(id, text, hidden) {
  const profile = agentOf(id)
  const live = unwrap(await host.request('session.resume', { session_id: id, profile, lazy: true, omit_messages: true, defer_history: true }))
  const sid = live?.session_id || id
  put($alias, sid, id)
  unwrap(await host.request('prompt.submit', { session_id: sid, profile, text, ...(hidden ? { display_kind: 'hidden' } : {}) }))
  return sid
}

async function reply(task, text, quiet) {
  const body = text.trim()
  if (!body) return false
  try {
    await send(task.id, body)
    if (!quiet) host.notify({ kind: 'success', message: 'Sent to the task.' })
    setTimeout(refresh, 1500)
    return true
  } catch (err) {
    host.notifyError?.(err, 'Could not send to this task.')
    return false
  }
}

async function addTask(text) {
  const body = text.trim()
  if (!body) return null
  const created = unwrap(await host.request('session.create', { profile: HOME }))
  put($alias, created.session_id, created.stored_session_id || created.session_id)
  unwrap(await host.request('prompt.submit', { session_id: created.session_id, profile: HOME, text: body }))
  setTimeout(refresh, 2500)
  return created.stored_session_id || created.session_id
}

async function setDone(task, done) {
  await rest('/done', { method: 'POST', body: { id: task.id, done, count: task.message_count } })
  refresh()
}

async function setDropped(task, dropped) {
  await rest('/drop', { method: 'POST', body: { id: task.id, dropped, count: task.message_count } })
  refresh()
}

/** Put back a task the scan (or you) set aside. */
async function toggleDropped(task) {
  try {
    await setDropped(task, false)
    host.notify({ kind: 'info', message: 'Moved back to your tasks.' })
  } catch (err) {
    host.notifyError?.(err, 'Could not change this task.')
  }
}

async function toggleDone(task) {
  const done = task.status === 'done'
  try {
    await setDone(task, !done)
    host.notify(
      done
        ? { kind: 'info', message: 'Moved back to your tasks.' }
        : { kind: 'success', message: 'Marked done.', action: { label: 'Undo', onClick: () => setDone(task, false).catch(() => null) } }
    )
  } catch (err) {
    host.notifyError?.(err, 'Could not change this task.')
  }
}

const openChat = (id) => host.openSession(id, { profile: agentOf(id) }).catch((err) => host.notifyError?.(err, 'Could not open the chat.'))
const openTask = (id) => {
  $selected.set(id)
  $mode.set('overview')
}

/* ─── The DuoTask chat of the day ────────────────────────────────────────── */

const SETUP = `You are DuoTask, my task partner inside Hermes. In this chat I check what is going on across my other Hermes chats and hand you new work.
Use the duotask tools and follow the duotask skill.
How to write here: short and plain, like a text from a colleague. One to three sentences per answer unless I ask for detail. No headings, no tables; a short list only when there are three or more items, one line each. Never paste or retell a task's reply: name the task as a link [task title](#duotask:TASK_ID) and say in a few words what it needs or what changed. I can open the task for the rest.
When I ask for real work (anything more than a quick answer), start it as its own task with duotask_start and tell me in one line.
Only mark a task done when I ask or say yes.
${NEXT_RULE}
Reply to this message with just "Ready."`

function briefPrompt(routine) {
  const date = new Date().toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })
  const inbox = $settings.get().inbox
  return `${routine ? `You are DuoTask, the user's task partner in Hermes. This is their scheduled morning brief; it lands in their Inbox and in DuoTask's Everything page. Write to them directly.
Brief for today.` : `Brief for ${date}.`}
Call duotask_list (days 2, status all).${inbox ? `
Then check my email from the last 24 hours with the email tools you have (look for Gmail tools with tool search if they are not loaded; check every connected account). Only read: never send, reply, archive, label or delete anything. Keep only mail from real people or services that needs me (a question, a deadline, a bill, a security or account warning); skip newsletters, promotions and notifications. If no email tool works, say so in one short line.` : ''}
Write the brief so I get it in five seconds: at most 6 short lines and 80 words, no headings, no intro.
First line: a one-sentence overview, e.g. "2 things need you, 3 are ready to look at, nothing is stuck."
Then one line per thing that needs me, most urgent first, as "[task title](#duotask:ID): what it needs" in under 12 words.${inbox ? `
Then at most 3 emails that need me, one line each: "Email from <sender>: what they want" in under 12 words.
For each email that needs real action from me (not just reading), also call duotask_start with suggest true, a short title like "Reply to <sender> about <topic>" and a prompt that says what to do and quotes the sender, subject and date, so it waits in my Suggested tab as a task I can start or dismiss. Skip any email you already suggested (check duotask_list and the Suggested tab first).` : ''}
Last line: "Start with" and the single most useful next step.
Leave out tasks that are fine or only ready for review unless there are none that need me; the Tasks page lists them.
${NEXT_RULE}
Tasks from other agents (from Claude Code or Codex) are read-only: include them like any task, with the agent's name, but never follow up on them. Do not send messages or change tasks on your own in a brief; anything you suggest goes to my Suggested tab and waits for me.`
}

/* The scheduled brief is a real Hermes routine named JOB, kept in step with DuoTask's settings: it runs
 * even when Desktop is closed, shows under Routines and files each brief into the Inbox. On a gateway
 * without cron.manage the page's own timer stands in (routineOk stays false). */

const JOB = 'DuoTask brief'
let routineOk = false
let syncing = null

function cronAt(at) {
  const [h, m] = String(at || '08:00').split(':').map((n) => parseInt(n, 10) || 0)
  return `${m} ${h} * * *`
}

async function syncRoutine() {
  if (syncing) return syncing
  syncing = (async () => {
    const settings = $settings.get()
    const on = settings.brief === true
    // The routine belongs to the Hermes profile that answers for DuoTask. The desktop page also loads in
    // other agent profiles; there it must never create a routine, and it removes any stray copy it finds.
    const who = await rest('/who').catch(() => null)
    const owner = settings.briefProfile || ''
    const mine = Boolean(who?.profile) && (!owner || owner === who.profile)
    const listed = unwrap(await host.request('cron.manage', { action: 'list', include_disabled: true }))
    const jobs = (listed?.jobs || []).filter((j) => j.name === JOB)
    if (!mine) {
      for (const job of jobs) await host.request('cron.manage', { action: 'remove', name: job.job_id }).catch(() => null)
      ctx.storage.set('routine', '')
      return
    }
    if (on && !owner) saveSettings({ briefProfile: who.profile })
    const sig = on ? `${who.profile}|${settings.briefAt}|${settings.inbox ? 1 : 0}|4` : 'off'
    routineOk = true
    if (ctx.storage.get('routine', '') === sig && jobs.length === (on ? 1 : 0)) return
    for (const job of jobs) unwrap(await host.request('cron.manage', { action: 'remove', name: job.job_id }))
    if (on) {
      // Only once the user has switched the morning brief on: opening the page never schedules a job by itself.
      const made = unwrap(await host.request('cron.manage', { action: 'add', name: JOB, schedule: cronAt(settings.briefAt), prompt: briefPrompt(true), deliver: 'inbox' }))
      if (made?.success === false || made?.error) throw new Error(made.error || 'Could not create the routine')
    }
    ctx.storage.set('routine', sig)
  })()
    .catch(() => {
      routineOk = false
      ctx.storage.set('routine', '')
    })
    .finally(() => {
      syncing = null
    })
  return syncing
}

function scanPrompt() {
  const inbox = $settings.get().inbox
  return `Fresh scan. Look through everything I have going on and tell me what to do next.
Call duotask_list (days 7, status all). Read (duotask_read) any task that needs me, looks stuck, or whose card seems out of date.${inbox ? `
Also check my email from the last 2 days with the email tools you have (read-only: never send, reply, archive, label or delete). For mail that needs action, call duotask_start with suggest true so it waits in my Suggested tab.` : ''}
Then call duotask_rank with my open tasks in the order I should do them (at most 10): what someone is waiting on, what unblocks other work, deadlines, then quick wins. Give each a why of a few words.
If something I should do has no task yet (a reply I owe, an obvious next step), suggest it with duotask_start (suggest true). Fix out-of-date cards with duotask_update. Tasks from other agents (Claude Code, Codex) are read-only: rank them, but you may set one aside with duotask_update dropped true like any other task; never follow up on them.
If a task's chat shows I have moved on from it (abandoned, replaced by other work, or I said I would not do it), call duotask_update with dropped true and a short note of why (under 10 words, e.g. 'Moved on to the new app'). Do not drop a task just because it is old or quiet. Never mark a task done yourself: only I do that.
Then reply in at most 6 short lines, no headings: the top 3 in order as "[task title](#duotask:ID): why", then one line on anything new you suggested or set aside (Set aside: <title>) if any.
${NEXT_RULE}`
}

const $scanning = atom(false)

async function runScan() {
  if ($scanning.get()) return
  $scanning.set(true)
  try {
    const id = await ensureToday(await fetchTasks($settings.get().days))
    briefing.add(id)
    await send(id, scanPrompt(), true)
  } catch (err) {
    host.notify?.({ kind: 'error', title: 'The scan did not start', message: String(err?.message || err) })
    $scanning.set(false)
  }
}

/** One-time cleanup: earlier versions hid the DuoTask chats from Hermes's sidebar. Put them back. */
async function unhideOldChats() {
  const ids = ctx.storage.get('hiddenChats', []) || []
  if (!ids.length) return
  for (const id of ids) await host.request('session.set_hidden', { session_id: id, hidden: false }).catch(() => null)
  ctx.storage.set('hiddenChats', [])
}

let opening = null
const dayIds = {}

/** The one Everything chat with DuoTask. Made the first time, then reused every day, so the sidebar
 *  never collects a chat per day and the conversation keeps its history. */
async function ensureToday(data) {
  const key = todayKey()
  const days = data?.days || {}
  const existing = days[key] || data?.everything || Object.values(days).filter(Boolean).sort().pop()
  if (existing) {
    dayIds[key] = existing
    if (days[key] !== existing) await rest('/day', { method: 'POST', body: { date: key, id: existing } }).catch(() => null)
    return existing
  }
  if (opening) return opening
  opening = (async () => {
    const created = unwrap(await host.request('session.create', { title: TITLE, profile: HOME }))
    const id = created.stored_session_id || created.session_id
    put($alias, created.session_id, id)
    // Another window may have made the chat first; its chat wins and this one stays empty.
    const owner = (await rest('/day', { method: 'POST', body: { date: key, id } })).days?.[key] || id
    dayIds[key] = owner
    if (owner === id) unwrap(await host.request('prompt.submit', { session_id: created.session_id, profile: HOME, text: SETUP, display_kind: 'hidden' }))
    return owner
  })()
  try {
    return await opening
  } finally {
    opening = null
    refresh()
  }
}

async function talk(text) {
  const body = text.trim()
  if (!body) return false
  try {
    const tasks = queryClient.getQueryData([...KEY, 'tasks', $settings.get().days])
    const id = await ensureToday(tasks)
    await send(id, quoted(body, $reply.get()))
    $reply.set(null)
    setTimeout(refresh, 800)
    return true
  } catch (err) {
    host.notifyError?.(err, 'Could not reach DuoTask.')
    return false
  }
}

const briefing = new Set()
let briefTrying = false

async function runBrief(force) {
  const settings = $settings.get()
  const last = ctx.storage.get('briefed', '')
  if (!force && (routineOk || !settings.brief || briefTrying || !briefDue(settings.briefAt, last))) return
  briefTrying = true
  try {
    const data = await fetchTasks(settings.days)
    const id = await ensureToday(data)
    briefing.add(id)
    await send(id, briefPrompt().replace('Morning brief', force ? 'Brief' : 'Morning brief'), true)
    // A brief you ask for before the brief time doesn't replace the scheduled one.
    if (!force || briefDue(settings.briefAt, '')) ctx.storage.set('briefed', todayKey())
  } catch {
    // Not marked as briefed, so the next minute's tick tries again.
  } finally {
    briefTrying = false
  }
}

/* ─── Follow-ups ─────────────────────────────────────────────────────────── */

const sending = new Set()

async function runProposal(p, approved) {
  if (sending.has(p.pid)) return
  sending.add(p.pid)
  let claimed = null
  try {
    // The backend hands each proposal to one caller only, and refuses a risky one without your Do it.
    claimed = (await rest('/claim', { method: 'POST', body: { pid: p.pid, approved } })).proposal
    if (!claimed) return
    const started = p.kind === 'new' ? await addTask(p.message) : (await send(p.task, p.message), null)
    await rest('/proposal', { method: 'POST', body: { pid: p.pid, state: approved ? 'sent' : 'auto', task: started || '' } })
    if (approved) host.notify({ kind: 'success', message: p.kind === 'new' ? 'Task started.' : 'Follow-up sent.' })
  } catch (err) {
    if (claimed) await rest('/proposal', { method: 'POST', body: { pid: p.pid, state: 'failed' } }).catch(() => null)
    if (approved) host.notifyError?.(err, 'Could not send the follow-up.')
  } finally {
    sending.delete(p.pid)
    refresh()
  }
}

function autoProposals(list) {
  const settings = $settings.get()
  ;(list || [])
    .filter((p) => p.state === 'pending' && !p.needs_ok && p.kind === 'followup' && settings.follow)
    .forEach((p) => runProposal(p, false))
}

const dismiss = (p) => rest('/proposal', { method: 'POST', body: { pid: p.pid, state: 'dismissed' } }).then(refresh, refresh)

/* ─── Notifications when work comes back ─────────────────────────────────── */

const lastStatus = new Map()

function announce(rows) {
  const first = lastStatus.size === 0
  rows.forEach((row) => {
    const before = lastStatus.get(row.task.id)
    lastStatus.set(row.task.id, row.status)
    if (first || !$settings.get().notify || before !== 'working') return
    if (row.status !== 'needs_input' && row.status !== 'review') return
    ctx.os?.notify?.({ title: `${LABEL[row.status]} · DuoTask`, body: row.title, activate: ROUTE })
  })
}

/* ─── Styles ─────────────────────────────────────────────────────────────── */

const CSS = `
.dt-page{--dtp-text:var(--ui-text-primary);--dtp-text2:var(--ui-text-secondary);--dtp-text3:var(--ui-text-tertiary);
 --dtp-line:var(--ui-stroke-secondary);--dtp-line3:var(--ui-stroke-tertiary,var(--ui-stroke-secondary));
 --dtp-hover:var(--portal-surface-row-hover,color-mix(in oklab,var(--ui-text-primary) 6%,transparent));
 --dtp-sel:var(--portal-surface-selected,color-mix(in oklab,var(--ui-text-primary) 10%,transparent));
 --dtp-card:var(--portal-surface-card,var(--ui-bg-card,color-mix(in oklab,var(--ui-text-primary) 5%,transparent)));
 --dtp-field:var(--portal-surface-field,color-mix(in oklab,var(--ui-text-primary) 4%,transparent));
 --dtp-accent:var(--portal-surface-brand,var(--ui-accent));
 --dtp-ink:color-mix(in oklab,var(--dtp-accent) 45%,var(--ui-text-primary));
 --dtp-needs:var(--portal-status-attention,var(--ui-yellow,#d9a400));
 --dtp-ready:var(--portal-status-online,var(--ui-green,#3fb950));
 height:100%;display:grid;grid-template-columns:210px minmax(0,1fr);color:var(--dtp-text);
 background:var(--portal-page-background,var(--ui-bg-editor));position:relative;isolation:isolate;
 font-family:var(--portal-font-body,inherit);font-size:13px;min-height:0;overflow:hidden}
.dt-page.dt-split{grid-template-columns:210px minmax(0,1fr) minmax(380px,46%)}
.dt-page.dt-narrow{grid-template-columns:minmax(0,1fr)}
.dt-col{display:flex;flex-direction:column;min-height:0;min-width:0}
.dt-nav{border-right:1px solid var(--dtp-line);padding:12px 8px;gap:2px;overflow:auto}
.dt-brand{display:flex;align-items:center;gap:8px;font-weight:600;font-size:15px;padding:4px 10px 12px;font-family:var(--portal-font-display,inherit)}
.dt-brandname{display:flex;flex-direction:column;line-height:1.2}
.dt-brandname small{font-size:11px;font-weight:400;color:var(--dtp-text3);font-family:var(--portal-font-body,inherit)}
.dt-brand .dt-mark{color:var(--dtp-ink)}
.dt-navi{display:flex;align-items:center;gap:10px;padding:7px 10px;border-radius:8px;border:0;background:none;color:var(--dtp-text2);
 cursor:pointer;font:inherit;width:100%;text-align:left}
.dt-navi:hover{background:var(--dtp-hover);color:var(--dtp-text)}
.dt-navi.dt-on{background:var(--dtp-sel);color:var(--dtp-text);font-weight:500}
.dt-navi .dt-badge{margin-left:auto;font-size:11px;color:var(--dtp-needs)}
.dt-navh{display:flex;align-items:center;padding:16px 10px 6px;color:var(--dtp-text3);font-size:12px}
.dt-sess{display:grid;grid-template-columns:16px 1fr;gap:0 8px;padding:6px 10px;border-radius:8px;border:0;background:none;width:100%;
 text-align:left;cursor:pointer;color:var(--dtp-text);font:inherit}
.dt-sess:hover{background:var(--dtp-hover)}
.dt-sess b{font-weight:400;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dt-sess span{grid-column:2;color:var(--dtp-text3);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dt-sess .codicon{color:var(--dtp-text3);margin-top:2px}
.dt-navfoot{margin-top:auto;padding-top:12px}
.dt-head{display:flex;align-items:center;gap:6px;padding:12px 16px 6px}
.dt-h1{font-size:15px;font-weight:600;flex:1;font-family:var(--portal-font-display,inherit)}
.dt-icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:7px;
 color:var(--dtp-text2);background:none;border:0;cursor:pointer;flex:none}
.dt-icon:hover{background:var(--dtp-hover);color:var(--dtp-text)}
/* Pixel-art icons (redesign) sit on a 24-unit grid: only 12px and 18px keep their strokes on whole pixels. */
.dt-page .codicon{font-size:12px;line-height:1}
.dt-icon .codicon,.dt-navi .codicon,.dt-brand .codicon{font-size:18px}
.dt-icon{width:32px;height:32px}
.dt-icon[disabled]{opacity:.4;cursor:default}
.dt-icon.dt-on{color:var(--dtp-ink)}
.dt-tabs{display:flex;gap:4px;padding:2px 12px 8px}
.dt-tab{border:0;background:none;color:var(--dtp-text2);padding:4px 10px;border-radius:7px;cursor:pointer;font:inherit}
.dt-tab:hover{background:var(--dtp-hover);color:var(--dtp-text)}
.dt-tab.dt-on{background:var(--dtp-sel);color:var(--dtp-text);font-weight:500}
.dt-tab .dt-n{margin-left:5px;color:var(--dtp-text3);font-size:11px}
.dt-field{display:flex;align-items:center;gap:8px;margin:4px 12px 8px;padding:0 6px 0 12px;border:1px solid var(--dtp-line);
 border-radius:12px;background:var(--dtp-field)}
.dt-field:focus-within{border-color:var(--dtp-accent)}
.dt-field input,.dt-field textarea{flex:1;border:0;outline:0;background:none;color:var(--dtp-text);font:inherit;padding:10px 0;resize:none;min-width:0}
.dt-field input::placeholder,.dt-field textarea::placeholder{color:var(--dtp-text3)}
.dt-settings{margin:4px 4px 8px;padding:10px 12px;border:1px solid var(--dtp-line);border-radius:10px;display:grid;gap:10px;font-size:12px}
.dt-setrow{display:flex;align-items:center;gap:10px;color:var(--dtp-text2)}
.dt-setrow > .dt-setlabel{flex:1;min-width:0}
.dt-setrow [role=switch]{flex:none}
.dt-setdays{display:flex;gap:2px;padding:2px;border-radius:8px;background:var(--dtp-field);border:1px solid var(--dtp-line)}
.dt-setdays .dt-tab{padding:3px 9px;font-size:12px}
.dt-setcol{flex-direction:column;align-items:stretch;gap:6px}
.dt-setrow input[type=time]{background:var(--dtp-field);border:1px solid var(--dtp-line);color:var(--dtp-text);border-radius:6px;padding:2px 4px;font:inherit}
.dt-scroll{flex:1;overflow:auto;min-height:0;padding:0 8px 16px}
.dt-sec{display:flex;align-items:center;gap:6px;padding:12px 8px 6px;color:var(--dtp-text2);font-weight:500;
 cursor:pointer;user-select:none;background:none;border:0;font:inherit;width:100%;text-align:left}
.dt-sec .dt-n{color:var(--dtp-text3);font-weight:400}
.dt-row{box-sizing:border-box;outline-offset:-2px;display:grid;grid-template-columns:22px 1fr auto;gap:2px 8px;padding:9px 10px;border-radius:9px;cursor:pointer;
 position:relative;border:0;background:none;width:100%;text-align:left;font:inherit;color:inherit}
.dt-row:hover{background:var(--dtp-hover)}
.dt-row.dt-on{background:var(--dtp-sel)}
.dt-row .dt-title{font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dt-row .dt-age{color:var(--dtp-text3);font-size:12px;padding-left:6px}
.dt-row .dt-sub{grid-column:2/4;color:var(--dtp-text3);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.dt-row .dt-next{grid-column:2/4;color:var(--dtp-text3);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;opacity:.85}
.dt-st{font-weight:500}
.dt-st-working{color:var(--dtp-ink)}.dt-st-needs_input{color:var(--dtp-needs)}.dt-st-review{color:var(--dtp-ready)}
.dt-st-waiting,.dt-st-stopped,.dt-st-snoozed,.dt-st-dropped{color:var(--dtp-text3)}.dt-st-done{color:var(--dtp-text3)}
.dt-ring2{display:block;flex:none;margin-top:2px;overflow:visible}
.dt-spinring{animation:dt-spin 1.1s linear infinite;transform-origin:50% 50%}
@keyframes dt-spin{to{transform:rotate(360deg)}}
.dt-tick{position:relative;width:16px;height:16px;margin-top:1px;cursor:pointer;display:block}
.dt-tick .dt-ring2{margin-top:0;transition:opacity .16s ease,transform .22s cubic-bezier(.3,.8,.2,1)}
.dt-tickmark{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;border-radius:50%;
 background:var(--dtp-ready);color:var(--ui-bg-editor,#000);opacity:0;transform:scale(.4) rotate(-30deg);
 transition:opacity .16s ease,transform .28s cubic-bezier(.34,1.56,.64,1)}
.dt-tick:hover .dt-ring2{opacity:0;transform:scale(1.4)}
.dt-tick:hover .dt-tickmark,.dt-tick.dt-pop .dt-tickmark{opacity:1;transform:none}
.dt-tickpath{stroke-dasharray:12;stroke-dashoffset:12;transition:stroke-dashoffset .25s ease .08s}
.dt-tick:hover .dt-tickpath,.dt-pop .dt-tickpath{stroke-dashoffset:0}
.dt-tick.dt-isdone .dt-tickmark{background:var(--dtp-sel);color:var(--dtp-text)}
.dt-tick.dt-isdone:hover .dt-tickmark .codicon{animation:dt-unspin .45s cubic-bezier(.3,.8,.2,1)}
.dt-tick .dt-tickmark .codicon{font-size:12px}
.dt-tick.dt-pop .dt-tickmark{animation:dt-pop .42s cubic-bezier(.34,1.56,.64,1)}
.dt-tick.dt-pop:after{content:'';position:absolute;inset:-2px;border-radius:50%;border:2px solid var(--dtp-ready);animation:dt-burst .42s ease-out forwards;pointer-events:none}
.dt-row:has(.dt-pop){transition:opacity .3s ease .15s;opacity:.55}
.dt-donepath{stroke-dasharray:12;animation:dt-draw .35s ease .1s backwards}
.dt-donefill{transform-origin:8px 8px;animation:dt-fill .3s cubic-bezier(.34,1.56,.64,1)}
@keyframes dt-pop{0%{transform:scale(1)}40%{transform:scale(1.35)}100%{transform:scale(1)}}
@keyframes dt-burst{from{transform:scale(.8);opacity:.8}to{transform:scale(2.1);opacity:0}}
@keyframes dt-draw{from{stroke-dashoffset:12}to{stroke-dashoffset:0}}
@keyframes dt-fill{from{transform:scale(.3)}to{transform:scale(1)}}
@keyframes dt-unspin{from{transform:rotate(0)}to{transform:rotate(-360deg)}}
@media (prefers-reduced-motion:reduce){.dt-page *,.dt-page *:before,.dt-page *:after{animation:none !important;transition:none !important}}
.dt-files{grid-column:2/4;display:flex;gap:8px;flex-wrap:wrap;margin-top:6px}
.dt-file{display:flex;flex-direction:column;gap:3px;min-width:130px;max-width:200px;padding:10px 12px;border-radius:10px;
 border:1px solid var(--dtp-line);background:var(--dtp-card);cursor:pointer;text-align:left;color:var(--dtp-text);font:inherit}
.dt-file:hover{border-color:var(--dtp-accent)}
.dt-file b{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dt-file span{color:var(--dtp-text3);font-size:12px}
.dt-bar{display:flex;align-items:center;gap:4px;padding:10px 14px;border-bottom:1px solid var(--dtp-line);min-height:49px;box-sizing:border-box}
.dt-bar .dt-count{color:var(--dtp-text3);font-size:12px;margin:0 6px}
.dt-bar-title{flex:1;min-width:0;display:flex;align-items:center;gap:8px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dt-detail{flex:1;overflow:auto;min-height:0}
.dt-scrollwrap{position:relative;flex:1;min-height:0;display:flex;flex-direction:column}
.dt-jump{position:absolute;right:20px;bottom:14px;z-index:5;width:38px;height:38px;display:inline-flex;align-items:center;justify-content:center;
 padding:0;border-radius:50%;border:1px solid var(--dtp-line);background:var(--portal-surface-floating,var(--ui-bg-elevated,var(--ui-bg-editor)));
 color:var(--dtp-text);cursor:pointer;box-shadow:0 6px 20px color-mix(in oklab,black 35%,transparent);animation:dt-jumpin .2s cubic-bezier(.3,.8,.2,1)}
.dt-jump .codicon{font-size:18px}
.dt-jump:hover{border-color:var(--dtp-text3);transform:translateY(-1px)}
@keyframes dt-jumpin{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.dt-inner{max-width:760px;margin:0 auto;padding:26px 28px 20px}
.dt-dh{font-size:21px;font-weight:600;line-height:1.3;margin:0 0 8px;font-family:var(--portal-font-display,inherit)}
.dt-sum{color:var(--dtp-text2);line-height:1.55;margin:0 0 8px}
.dt-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;color:var(--dtp-text3);margin-bottom:14px}
.dt-goal{color:var(--dtp-text2);line-height:1.5;margin:0 0 6px}
.dt-goal b{color:var(--dtp-text3);font-weight:500;margin-right:8px;font-size:11px;text-transform:uppercase;letter-spacing:.05em}
.dt-link{background:none;border:0;padding:0;color:var(--dtp-ink);cursor:pointer;font:inherit;display:inline-flex;align-items:center;gap:4px}
.dt-link:hover{text-decoration:underline}
.dt-openlink{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;border:1px solid var(--dtp-line);
 background:none;color:var(--dtp-text);font:inherit;font-weight:500;cursor:pointer;transition:border-color .15s,background .15s}
.dt-openlink:hover{background:var(--dtp-hover);border-color:var(--dtp-text3)}
.dt-steps{margin-top:18px}
.dt-earlier{display:flex;align-items:center;gap:6px;color:var(--dtp-text3);background:none;border:0;padding:4px 0;cursor:pointer;font:inherit}
.dt-earlier:hover{color:var(--dtp-text)}
.dt-step{display:flex;align-items:flex-start;gap:8px;padding:5px 0;color:var(--dtp-text2);line-height:1.45}
.dt-step .codicon{margin-top:2px;flex:none}
.dt-step.dt-done{color:var(--dtp-text3)}
.dt-step.dt-cur{color:var(--dtp-text);font-weight:500}
.dt-step.dt-todo{color:var(--dtp-text3)}
.dt-bubble{margin-top:6px;padding:12px 16px;border-radius:16px;background:var(--dtp-card);border:1px solid var(--dtp-line3);line-height:1.55;overflow-wrap:anywhere;position:relative}
.dt-bubble pre{white-space:pre-wrap}
.dt-clamp{max-height:300px;overflow:hidden;-webkit-mask-image:linear-gradient(#000 70%,transparent);mask-image:linear-gradient(#000 70%,transparent)}
.dt-more{display:block;margin-top:6px;background:none;border:0;padding:0;color:var(--dtp-text2);cursor:pointer;font:inherit;font-weight:500}
.dt-more:hover{color:var(--dtp-text)}
.dt-actions{display:flex;gap:8px;margin-top:14px}
.dt-btn{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--dtp-line);background:var(--dtp-card);color:var(--dtp-text);
 border-radius:9px;padding:6px 12px;cursor:pointer;font:inherit;font-weight:500}
.dt-btn:hover{border-color:var(--dtp-accent)}
.dt-btn.dt-primary{background:var(--dtp-text);color:var(--ui-bg-editor,var(--dtp-card));border-color:transparent}
.dt-btn[disabled]{opacity:.5;cursor:default}
.dt-working{display:flex;align-items:center;gap:8px;color:var(--dtp-text2);padding:8px 0}
.dt-compose{padding:8px 18px 14px}
.dt-compose .dt-field{max-width:760px;margin:0 auto;align-items:flex-end}
.dt-compose .dt-field{align-items:center;min-height:44px;box-sizing:border-box}
.dt-page .dt-field textarea{box-sizing:border-box;display:block;margin:0;padding:12px 0;min-height:44px;max-height:160px;
 line-height:20px;font-size:13px;overflow-y:auto;border:0;box-shadow:none;background:none}
.dt-modes{max-width:760px;margin:0 auto 6px;display:flex;gap:4px}
.dt-chips{display:flex;gap:6px;flex-wrap:wrap;max-width:760px;margin:0 auto 8px}
.dt-chip{border:1px solid var(--dtp-line);background:none;color:var(--dtp-text2);border-radius:999px;padding:4px 11px;cursor:pointer;font:inherit;font-size:12px}
.dt-chip:hover,.dt-chip.dt-on{color:var(--dtp-text);border-color:var(--dtp-accent)}
.dt-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;min-height:240px;height:100%;color:var(--dtp-text3);text-align:center;padding:24px;line-height:1.5}
.dt-empty b{color:var(--dtp-text2);font-weight:500;font-size:14px}
/* Keep clear of the app's window buttons, which sit over the top-right corner of the page. */
.dt-page > .dt-col:last-child > .dt-bar,.dt-page > .dt-col:last-child > .dt-head{padding-inline-end:max(14px,calc(var(--window-controls-right,0px) + 10px))}
.dt-modes{position:relative;z-index:0;max-width:760px;margin:0 auto -12px !important;padding-left:28px;box-sizing:border-box;height:40px;display:flex;align-items:flex-start}
.dt-compose .dt-field{position:relative;z-index:1;background:var(--ui-bg-editor,var(--dtp-field))}
.dt-flip{display:inline-flex;align-items:flex-start;gap:10px;border:0;background:none;padding:0;cursor:pointer;font:inherit;color:var(--dtp-text3)}
.dt-flip-card{width:62px;height:40px;box-sizing:border-box;border-radius:9px;border:1px solid var(--dtp-line3);
 background:var(--dtp-card);display:flex;align-items:flex-start;gap:6px;padding:8px 9px 0;
 transition:transform .2s cubic-bezier(.3,.8,.2,1),border-color .15s}
.dt-flip-glyph{display:inline-flex;color:var(--dtp-text2);line-height:1}
.dt-flip-glyph .codicon{font-size:12px}
.dt-flip-glyph .dt-ring2{margin:0}
.dt-flip-lines{flex:1;display:flex;flex-direction:column;gap:3px;padding-top:3px}
.dt-flip-lines i{display:block;height:1.5px;border-radius:1px;background:var(--dtp-text3);opacity:.55}
.dt-flip-lines i:last-child{width:65%}
.dt-flip-label{padding-top:8px;font-size:13px;font-weight:500;opacity:0;transform:translateX(-4px);transition:opacity .18s,transform .2s cubic-bezier(.3,.8,.2,1)}
.dt-flip:hover .dt-flip-card,.dt-flip:focus-visible .dt-flip-card{transform:translateY(-3px);border-color:var(--dtp-line)}
.dt-flip:hover .dt-flip-label,.dt-flip:focus-visible .dt-flip-label{opacity:1;transform:none;color:var(--dtp-text2)}
.dt-menuwrap{position:relative}
.dt-menu{position:absolute;right:0;top:36px;z-index:30;min-width:210px;padding:6px;border-radius:12px;border:1px solid var(--dtp-line);
 background:var(--portal-surface-floating,var(--ui-bg-elevated,var(--ui-bg-editor)));box-shadow:0 10px 30px color-mix(in oklab,var(--ui-bg-editor,black) 70%,transparent)}
.dt-mh{padding:6px 8px 4px;color:var(--dtp-text3);font-size:12px}
.dt-mi{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:0;background:none;border-radius:7px;color:var(--dtp-text);font:inherit;cursor:pointer;text-align:left}
.dt-mi > span:first-child{flex:1}
.dt-mi:hover{background:var(--dtp-hover)}
.dt-mcheck{color:var(--dtp-ink);display:inline-flex}
.dt-msep{height:1px;background:var(--dtp-line);margin:6px 4px}
.dt-msub{padding-left:10px}
.dt-row .dt-files{position:relative;padding-left:14px;margin-left:-14px}
.dt-row .dt-files:before{content:'';position:absolute;left:-7px;top:-4px;bottom:50%;width:10px;border-left:1.5px solid var(--dtp-line);border-bottom:1.5px solid var(--dtp-line);border-bottom-left-radius:8px}
/* App-wide rules that must not reach this page. */
.dt-page{user-select:text;-webkit-user-select:text}
.dt-page button,.dt-page [role=button]{user-select:none;-webkit-user-select:none}
.dt-page .dt-icon,.dt-page .dt-tab,.dt-page .dt-chip,.dt-page .dt-navi,.dt-page .dt-sess,.dt-page .dt-row,.dt-page .dt-flip,.dt-page .dt-link,.dt-page .dt-openlink,.dt-page .dt-mi{min-height:0 !important}
.dt-page input,.dt-page textarea{font-size:13px !important}
.dt-page input[type=time]{color-scheme:dark light}
.dt-page .dt-scroll,.dt-page .dt-detail,.dt-page .dt-nav{scrollbar-width:thin}
.dt-page.dt-split.dt-tight{grid-template-columns:176px minmax(260px,1fr) minmax(340px,52%)}
.dt-setrow{flex-wrap:wrap}
.dt-page .dt-event{display:block;line-height:1.6}
.dt-page .dt-event > .codicon,.dt-page .dt-event > svg{display:inline-block;vertical-align:-2px;margin-right:5px}
.dt-note{margin:0 12px 8px;padding:8px 10px;border-radius:9px;border:1px dashed var(--dtp-line);color:var(--dtp-text3);font-size:12px;line-height:1.45}
.dt-note code{font-family:var(--portal-font-mono,monospace)}
.dt-feed{max-width:780px;margin:0 auto;padding:18px 24px 12px;display:flex;flex-direction:column;gap:10px}
.dt-sep{align-self:center;color:var(--dtp-text3);font-size:12px;padding:10px 0 2px}
.dt-me{align-self:flex-end;max-width:78%;padding:10px 14px;border-radius:16px 16px 4px 16px;white-space:pre-wrap;line-height:1.5;overflow-wrap:anywhere;
 background:var(--dt-user-bubble,var(--dtp-sel));border:1px solid var(--dt-user-bubble-border,transparent)}
.dt-thread{display:flex;flex-direction:column;gap:6px}
.dt-thead{display:flex;align-items:center;justify-content:flex-start;align-self:flex-start;gap:6px;color:var(--dtp-text2);padding-left:18px;position:relative;background:none;border:0;font:inherit;cursor:pointer;text-align:left}
.dt-thead:before{content:'';position:absolute;left:4px;top:9px;width:10px;height:12px;border-left:1.5px solid var(--dtp-line);border-top:1.5px solid var(--dtp-line);border-top-left-radius:8px}
.dt-thead:hover span{text-decoration:underline}
.dt-thead .dt-ring2{margin:0}
.dt-event{display:flex;align-items:center;gap:6px;color:var(--dtp-text3);font-size:12px;padding:2px 4px;flex-wrap:wrap}
.dt-ask > div:first-child{line-height:1.5}
.dt-page .dt-link{display:inline;text-align:left;width:auto;white-space:normal;vertical-align:baseline}
.dt-event .dt-link{flex:0 1 auto}
.dt-ask .dt-link{font-weight:500}
.dt-ask{border:1px solid var(--dtp-needs);border-radius:12px;padding:10px 14px;display:grid;gap:6px;background:var(--dtp-card)}
.dt-ask small{color:var(--dtp-text3)}
.dt-spark{color:var(--dtp-ink)}
.dt-feed{gap:14px;padding-top:22px}
.dt-feed .dt-bubble{margin-top:0}
.dt-duo{align-self:flex-start;max-width:86%}
.dt-clamp-s{max-height:132px}
.dt-page .dt-bubble a{color:var(--dtp-text);text-decoration:underline;text-decoration-color:var(--dtp-line);text-underline-offset:3px}
.dt-page .dt-bubble a:hover{text-decoration-color:currentColor}
.dt-earlier{align-self:center;background:none;border:0;color:var(--dtp-text3);font:inherit;font-size:12px;cursor:pointer;padding:2px 6px}
.dt-earlier:hover{color:var(--dtp-text2)}
.dt-tline{display:flex;align-items:center;gap:8px;padding:2px 6px;color:var(--dtp-text2);font-size:13px}
.dt-tline .dt-ring2{margin:0;flex:none}
.dt-tverb{color:var(--dtp-text3)}
.dt-tline .dt-link{color:var(--dtp-text);text-decoration:underline;text-decoration-color:var(--dtp-line);text-underline-offset:3px}
.dt-tline .dt-link:hover{text-decoration-color:currentColor}
.dt-new{display:flex;align-items:center;gap:10px;color:var(--dtp-ink);font-size:12px;margin:2px 0}
.dt-new:before,.dt-new:after{content:'';flex:1;height:1px;background:color-mix(in oklab,var(--dtp-accent) 55%,transparent)}
.dt-page .dt-ask{display:flex;align-items:center;gap:10px;padding:8px 10px 8px 14px;border:1px solid var(--dtp-line);border-radius:12px;background:var(--dtp-card)}
.dt-askdot{width:7px;height:7px;border-radius:50%;background:var(--dtp-needs);flex:none}
.dt-asktext{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dt-srctag{display:inline-block;margin-right:6px;padding:0 6px;border-radius:5px;border:1px solid var(--dtp-line);color:var(--dtp-text2);font-size:11px;line-height:16px}
.dt-readonly{max-width:760px;margin:0 auto;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 14px;border-radius:12px;border:1px dashed var(--dtp-line);color:var(--dtp-text3);position:relative;z-index:1;background:var(--ui-bg-editor,var(--dtp-field))}
.dt-srcask{margin:0 12px 10px;align-items:flex-start}
.dt-asktext.dt-wrap{white-space:normal;line-height:1.45}
.dt-scan{display:inline-flex;align-items:center;gap:6px;padding:4px 11px;border-radius:999px;border:1px solid var(--dtp-line);background:none;color:var(--dtp-text);font:inherit;font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;transition:border-color .15s,background .15s}
.dt-scan:hover:not(:disabled){border-color:var(--dtp-text3);background:var(--dtp-hover)}
.dt-scan:disabled{color:var(--dtp-text3);cursor:default}
.dt-scan .codicon{color:var(--dtp-ink)}
.dt-rank{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;margin-right:6px;border-radius:5px;background:color-mix(in oklab,var(--dtp-accent) 22%,transparent);color:var(--dtp-text);font-size:11px;font-weight:600;vertical-align:1px}
.dt-decide{max-width:520px;border:1px solid var(--dtp-line);border-radius:14px;padding:14px 16px;background:var(--dtp-card);display:grid;gap:8px;margin:6px 0}
.dt-decide-head{display:flex;align-items:flex-start;gap:10px}
.dt-decide-head b{flex:1;font-weight:600;line-height:1.4}
.dt-decide p{margin:0;color:var(--dtp-text3);line-height:1.45}
.dt-decide-btns{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:4px}
.dt-decide-btns .dt-btn{justify-content:center}
.dt-chips .dt-scan{margin-right:2px}
.dt-page .dt-field textarea{field-sizing:content;resize:none}
/* Keep the feed's layout separate from the message box, so typing never re-lays out the conversation. */
.dt-page .dt-detail{contain:content}
.dt-page .dt-compose{contain:layout style}
.dt-fchips{display:flex;gap:6px;flex-wrap:wrap;padding:0 12px 10px}
.dt-fchip{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;border:1px solid var(--dtp-line);background:none;color:var(--dtp-text2);font:inherit;font-size:12px;cursor:pointer;transition:background .15s,border-color .15s,color .15s}
.dt-fchip span{color:var(--dtp-text3);font-size:11px}
.dt-fchip:hover{border-color:var(--dtp-text3);color:var(--dtp-text)}
.dt-fchip.dt-on{background:color-mix(in oklab,var(--dtp-accent) 20%,transparent);border-color:color-mix(in oklab,var(--dtp-accent) 60%,transparent);color:var(--dtp-text)}
.dt-fchip.dt-on span{color:var(--dtp-text2)}
.dt-fclear{background:none;border:0;color:var(--dtp-text3);font:inherit;font-size:12px;cursor:pointer;padding:3px 6px}
.dt-fclear:hover{color:var(--dtp-text)}
.dt-hit{background:color-mix(in oklab,var(--dtp-accent) 35%,transparent);color:inherit;border-radius:3px;padding:0 1px}
.dt-hits{color:var(--dtp-text3);font-size:12px;white-space:nowrap}
.dt-sec .dt-n{margin-left:2px}
/* Concentric corners: a control sitting in a rounded box gets the box's radius minus the gap between
 * them, so both curves share a centre and the gap stays even around the corner. */
.dt-page .dt-menu{border-radius:12px;padding:6px}
.dt-page .dt-mi{border-radius:6px}
.dt-page .dt-setdays{border-radius:8px;padding:2px}
.dt-page .dt-setdays .dt-tab{border-radius:6px}
.dt-page .dt-field{border-radius:12px}
.dt-page .dt-field .dt-icon{border-radius:6px}
.dt-page .dt-ask{border-radius:16px;padding:8px 8px 8px 14px}
.dt-page .dt-ask .dt-btn{border-radius:8px}
.dt-page .dt-decide{border-radius:20px;padding:14px}
.dt-page .dt-decide .dt-btn{border-radius:6px}
.dt-page .dt-decide .dt-decide-head .dt-icon{border-radius:6px}
.dt-page .dt-settings{border-radius:14px;padding:6px 8px}
.dt-line{position:relative;display:flex}
.dt-line > .dt-bubble{flex:0 1 auto}
.dt-line-me{justify-content:flex-end}
.dt-line-me .dt-me{flex:0 1 auto}
.dt-replybtn{position:absolute;top:6px;right:-8px;transform:translateX(100%);display:inline-flex;align-items:center;gap:4px;height:26px;padding:0 8px;
 border-radius:999px;border:1px solid var(--dtp-line);background:var(--ui-bg-elevator,var(--portal-surface-floating,var(--ui-bg-editor)));color:var(--dtp-text2);font:inherit;font-size:12px;cursor:pointer;
 opacity:0;pointer-events:none;transition:opacity .12s ease;z-index:2;white-space:nowrap}
.dt-line:hover .dt-replybtn,.dt-line:focus-within .dt-replybtn{opacity:1;pointer-events:auto}
.dt-replybtn:hover{color:var(--dtp-text);border-color:var(--dtp-text3)}
.dt-line-me .dt-replybtn{right:auto;left:-8px;transform:translateX(-100%)}
.dt-replychip{max-width:760px;width:100%;margin:0 auto 6px;display:flex;align-items:center;gap:10px;padding:8px 10px 8px 12px;border-radius:12px;border:1px solid var(--dtp-line);background:var(--dtp-card)}
.dt-replybar{width:3px;align-self:stretch;border-radius:2px;background:var(--dtp-ink);flex:none}
.dt-replytext{flex:1;min-width:0;display:flex;flex-direction:column;line-height:1.35}
.dt-replytext b{font-size:12px;font-weight:600;color:var(--dtp-text)}
.dt-replytext span{font-size:12px;color:var(--dtp-text3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dt-replyx{background:none;border:0;color:var(--dtp-text3);cursor:pointer;padding:2px;border-radius:6px;display:inline-flex}
.dt-replyx:hover{color:var(--dtp-text);background:var(--dtp-hover)}
/* In the narrow column the hover button can't stick out to the side, so it sits inside the corner. */
.dt-split .dt-replybtn{right:6px;transform:none;top:-10px}
.dt-split .dt-line-me .dt-replybtn{left:6px;right:auto}
.dt-me-q{display:flex;flex-direction:column;gap:6px}
.dt-me-quote{display:flex;gap:8px;font-size:12px;opacity:.85;line-height:1.4}
.dt-me-quote > span:last-child{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-wrap}
.dt-me-qbar{width:3px;flex:none;border-radius:2px;background:currentColor;opacity:.5}
.dt-filegrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px;padding:4px 16px 16px}
.dt-filegrid .dt-file{max-width:none}
`

function useStyle() {
  useEffect(() => {
    const id = 'duotask-style'
    document.getElementById(id)?.remove()
    const style = document.createElement('style')
    style.id = id
    style.textContent = CSS
    document.head.appendChild(style)
    return () => style.remove()
  }, [])
}

/* ─── Small components ───────────────────────────────────────────────────── */

const icon = (name, extra) => jsx(Codicon, { name, ...extra })

function IconButton({ name, tip, onClick, disabled, on }) {
  const button = jsx('button', {
    type: 'button',
    className: 'dt-icon' + (on ? ' dt-on' : ''),
    onClick,
    disabled,
    'aria-label': tip,
    children: icon(name)
  })
  return Tip ? jsx(Tip, { content: tip, children: button }) : button
}

const TONE = { working: 'var(--dtp-accent)', needs_input: 'var(--dtp-needs)', review: 'var(--dtp-ready)', done: 'var(--dtp-ready)' }

/** Progress ring: an arc for how far along it is, dots when it waits, filled with a tick when done. */
function Ring({ status, progress, size = 16 }) {
  const r = 6.25
  const c = 2 * Math.PI * r
  const tone = TONE[status] || 'var(--dtp-text3)'
  const svg = (children, extra) =>
    jsx('svg', { className: 'dt-ring2' + (extra ? ' ' + extra : ''), width: size, height: size, viewBox: '0 0 16 16', role: 'img', 'aria-label': LABEL[status], children })
  if (status === 'done')
    return svg([
      jsx('circle', { className: 'dt-donefill', cx: 8, cy: 8, r: 7.25, fill: tone }, 'b'),
      jsx('path', { className: 'dt-donepath', d: 'M4.9 8.3l2.1 2.1 4.2-4.4', fill: 'none', stroke: 'var(--ui-bg-editor, currentColor)', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }, 't')
    ])
  if (status === 'waiting' || status === 'stopped' || status === 'snoozed')
    return svg(jsx('circle', { cx: 8, cy: 8, r, fill: 'none', stroke: tone, strokeWidth: 1.7, strokeDasharray: '0.01 3.27', strokeLinecap: 'round' }))
  const part = status === 'working' ? 0.3 : Math.min(0.9, Math.max(0.15, progress ?? (status === 'review' ? 0.85 : 0.35)))
  return svg(
    [
      jsx('circle', { cx: 8, cy: 8, r, fill: 'none', stroke: tone, strokeOpacity: 0.18, strokeWidth: 1.8 }, 't'),
      jsx('circle', { cx: 8, cy: 8, r, fill: 'none', stroke: tone, strokeWidth: 1.8, strokeLinecap: 'round', strokeDasharray: `${part * c} ${c}`, transform: 'rotate(-90 8 8)' }, 'a')
    ],
    status === 'working' ? 'dt-spinring' : ''
  )
}

/** An inline task name that opens the task. A span, because app-wide button rules make buttons blocks. */
function TaskLink({ id, children, onClick }) {
  const go = onClick || (() => openTask(id))
  return jsx('span', {
    className: 'dt-link',
    role: 'link',
    tabIndex: 0,
    onClick: (e) => {
      e.stopPropagation()
      go()
    },
    onKeyDown: (e) => {
      if (e.key === 'Enter') go()
    },
    children
  })
}

const Spin = () => (GlyphSpinner ? jsx(GlyphSpinner, {}) : '…')

function Markdown({ text }) {
  const onClick = (event) => {
    const link = event.target?.closest?.('a')
    const href = link?.getAttribute?.('href') || ''
    const match = href.match(/#duotask:(.+)$/)
    if (!match) return
    event.preventDefault()
    event.stopPropagation()
    try {
      openTask(decodeURIComponent(match[1]))
    } catch {
      openTask(match[1])
    }
  }
  return jsx('div', {
    onClickCapture: onClick,
    children: MessageTextContent ? jsx(MessageTextContent, { text }) : jsx('pre', { children: text })
  })
}

function Collapse({ text, open: start, short }) {
  const [open, setOpen] = useState(Boolean(start))
  const long = short ? text.length > 360 || text.split('\n').length > 6 : text.length > 700 || text.split('\n').length > 14
  return jsxs(Fragment, {
    children: [
      jsx('div', { className: long && !open ? (short ? 'dt-clamp dt-clamp-s' : 'dt-clamp') : '', children: jsx(Markdown, { text }) }),
      long ? jsx('button', { type: 'button', className: 'dt-more', onClick: () => setOpen(!open), children: open ? 'Show less' : 'Show more' }) : null
    ]
  })
}

function Files({ paths }) {
  if (!paths || !paths.length) return null
  return jsx('div', {
    className: 'dt-files',
    children: paths.slice(0, 4).map((path) =>
      jsxs(
        'button',
        {
          type: 'button',
          className: 'dt-file',
          title: `${path}\nClick to show it in its folder`,
          onClick: (event) => {
            event.stopPropagation()
            ctx.os?.revealPath?.(path)
          },
          children: [jsx('b', { children: fileName(path) }), jsx('span', { children: fileKind(path) })]
        },
        path
      )
    )
  })
}

function Composer({ placeholder, onSend, children }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const box = useRef(null)
  useEffect(() => {
    // Reading scrollHeight forces a layout of the whole page on every keystroke, which is slow next to
    // a long feed. Chromium sizes the box itself with field-sizing; the measure is only a fallback.
    const el = box.current
    if (!el || CSS.supports?.('field-sizing', 'content')) return
    el.style.height = 'auto'
    el.style.height = Math.max(44, Math.min(el.scrollHeight, 160)) + 'px'
  }, [text])
  const submit = async () => {
    if (!text.trim() || busy) return
    setBusy(true)
    const ok = await onSend(text)
    setBusy(false)
    if (ok) setText('')
  }
  return jsxs('div', {
    className: 'dt-compose',
    children: [
      children,
      jsxs('div', {
        className: 'dt-field',
        children: [
          jsx('textarea', {
            ref: box,
            rows: 1,
            value: text,
            placeholder,
            onChange: (e) => setText(e.target.value),
            onKeyDown: (e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) {
                e.preventDefault()
                submit()
              }
            }
          }),
          busy
            ? jsx('span', { className: 'dt-icon', children: jsx(Spin, {}) })
            : jsx(IconButton, { name: 'send', tip: 'Send (Enter)', onClick: submit, disabled: !text.trim() })
        ]
      })
    ]
  })
}

/* ─── Left column ────────────────────────────────────────────────────────── */

const AGENTS = { 'claude-code': 'Claude Code', codex: 'Codex' }

function ScanButton({ label }) {
  const scanning = useValue($scanning)
  return jsxs('button', {
    type: 'button',
    className: 'dt-scan',
    disabled: scanning,
    title: 'Look through all your tasks now, re-order them by what to do next, and suggest anything missing',
    onClick: runScan,
    children: [scanning ? jsx(Spin, {}, 's') : icon('sparkle'), scanning ? 'Scanning…' : label || 'Scan now']
  })
}

function useSources() {
  return useQuery({ queryKey: [...KEY, 'sources'], queryFn: () => rest('/sources'), refetchInterval: 120000, retry: 0 })
}

async function setSource(key, on) {
  try {
    await rest('/sources', { method: 'POST', body: { key, on } })
  } catch (err) {
    host.notify?.({ kind: 'error', title: 'DuoTask could not save that', message: `${err?.message || err} Run hermes gateway restart, then try again.` })
  }
  refresh()
}

/** Asks once per agent found on this computer whether its sessions may show up in Tasks. */
function SourcePrompt() {
  const found = useSources().data
  const next = (found?.sources || []).find((src) => src.recent > 0 && !(found.asked || []).includes(src.key))
  if (!next) return null
  return jsxs('div', {
    className: 'dt-ask dt-srcask',
    children: [
      jsx('span', { className: 'dt-spark', children: icon('plug') }, 'i'),
      jsxs('span', {
        className: 'dt-asktext dt-wrap',
        children: [
          jsx('b', { children: next.key === 'agents' ? 'Show your other agents’ chats here too?' : `Show your ${next.label} sessions here?` }, 'b'),
          next.key === 'agents'
            ? ` One list for everything: ${next.recent} of your other Hermes agents were active this week. DuoTask reads their chats (${next.where}); a reply goes to the agent that owns the chat.`
            : ` ${next.recent} were active this week. Finished ones go to Ready for review, so only what still needs something stays at the top. Read-only (${next.where}): DuoTask never changes or continues them.`
        ]
      }, 't'),
      jsx('button', { type: 'button', className: 'dt-btn dt-primary', onClick: () => setSource(next.key, true), children: 'Show them' }, 'y'),
      jsx('button', { type: 'button', className: 'dt-btn', onClick: () => setSource(next.key, false), children: 'Not now' }, 'n')
    ]
  })
}

function AgentToggles() {
  const found = useSources().data
  const list = found?.sources || []
  if (!list.length) return null
  return jsxs('div', {
    className: 'dt-setrow dt-setcol',
    children: [
      jsx('span', { className: 'dt-setlabel', children: 'Also list chats from' }, 'l'),
      ...list.map((src) => {
        const on = (found.on || []).includes(src.key)
        return jsxs('label', {
          className: 'dt-setrow',
          title: `Reads ${src.where}`,
          children: [
            jsx('span', { className: 'dt-setlabel', children: `${src.label}${src.recent ? ` · ${src.recent} this week` : ''}` }),
            Switch
              ? jsx(Switch, { checked: on, onCheckedChange: (value) => setSource(src.key, value) })
              : jsx('input', { type: 'checkbox', checked: on, onChange: (e) => setSource(src.key, e.target.checked) })
          ]
        }, src.key)
      })
    ]
  })
}

function Settings() {
  const s = useValue($settings)
  const toggle = (key, label) =>
    jsxs('label', {
      className: 'dt-setrow',
      children: [
        jsx('span', { className: 'dt-setlabel', children: label }),
        Switch
          ? jsx(Switch, { checked: Boolean(s[key]), onCheckedChange: (value) => saveSettings({ [key]: value }) })
          : jsx('input', { type: 'checkbox', checked: Boolean(s[key]), onChange: (e) => saveSettings({ [key]: e.target.checked }) })
      ]
    })
  return jsxs('div', {
    className: 'dt-settings',
    children: [
      toggle('brief', 'Morning brief'),
      s.brief
        ? jsxs('label', {
            className: 'dt-setrow',
            children: [jsx('span', { className: 'dt-setlabel', children: 'Brief at' }), jsx('input', { type: 'time', value: s.briefAt, onChange: (e) => saveSettings({ briefAt: e.target.value || '08:00' }) })]
          })
        : null,
      toggle('inbox', 'Check my email in the brief'),
      jsx(AgentToggles, {}),
      toggle('follow', 'Send safe follow-ups by itself'),
      toggle('ai', 'AI plan cards'),
      toggle('notify', 'Notify me when work comes back'),
      jsxs('div', {
        className: 'dt-setrow dt-setcol',
        children: [
          jsx('span', { className: 'dt-setlabel', children: 'Show tasks from the last' }, 'l'),
          jsx('div', {
            className: 'dt-setdays',
            children: [[1, 'Day'], [7, 'Week'], [30, 'Month']].map(([days, label]) =>
              jsx('button', { type: 'button', className: 'dt-tab' + (s.days === days ? ' dt-on' : ''), onClick: () => saveSettings({ days }), children: label }, days)
            )
          }, 'd')
        ]
      }),
    ]
  })
}

function Nav({ rows, counts }) {
  const view = useValue($view)
  const [settings, setSettings] = useState(false)
  const item = (name, glyph, label, badge) =>
    jsxs('button', {
      type: 'button',
      className: 'dt-navi' + (view === name ? ' dt-on' : ''),
      onClick: () => $view.set(name),
      children: [icon(glyph), label, badge ? jsx('span', { className: 'dt-badge', children: badge }) : null]
    })
  const sessions = rows.filter((r) => r.status === 'working' || r.status === 'stopped' || r.status === 'needs_input').slice(0, 6)
  return jsxs('div', {
    className: 'dt-col dt-nav',
    children: [
      jsxs('div', { className: 'dt-brand', children: [jsx('span', { className: 'dt-mark', children: icon('sparkle') }, 'm'), jsxs('span', { className: 'dt-brandname', children: ['DuoTask', jsx('small', { children: 'Do your task, together' }, 's')] }, 'n')] }),
      item('tasks', 'checklist', 'Tasks', counts.needs ? `${counts.needs} need you` : ''),
      item('everything', 'layers', 'Everything'),
      jsx('div', { className: 'dt-navh', children: 'Sessions' }),
      sessions.length
        ? sessions.map((r) =>
            jsxs(
              'button',
              {
                type: 'button',
                className: 'dt-sess',
                title: 'Open this chat',
                onClick: () => openChat(r.task.id),
                children: [icon('code'), jsx('b', { children: r.title }), jsx('span', { children: `${LABEL[r.status]} · ${agoLong(r.task.updated_at)}` })]
              },
              r.task.id
            )
          )
        : jsx('div', { className: 'dt-event', children: 'Nothing running right now.' }),
      jsxs('div', {
        className: 'dt-navfoot',
        children: [
          settings ? jsx(Settings, {}) : null,
          jsxs('button', { type: 'button', className: 'dt-navi' + (settings ? ' dt-on' : ''), onClick: () => setSettings(!settings), children: [icon('settings-gear'), 'Settings'] })
        ]
      })
    ]
  })
}

/* ─── Everything feed ────────────────────────────────────────────────────── */

/** Group feed items into blocks: date separators, and runs of updates from the same task under one header. */
function groupFeed(items, seen, opened = Infinity) {
  const blocks = []
  let marked = !seen
  let lastAt = 0
  let lastDay = ''
  items.forEach((item) => {
    const day = new Date(item.at * 1000).toDateString()
    if (day !== lastDay || item.at - lastAt > 45 * 60) {
      blocks.push({ kind: 'sep', id: 'sep' + item.id, at: item.at, label: `${dayLabel(item.at)} ${clock(item.at)}` })
      lastDay = day
    }
    lastAt = item.at
    if (!marked && item.at > seen && item.at <= opened && item.kind !== 'me') {
      blocks.push({ kind: 'new', id: 'new' + item.id })
      marked = true
    }
    const prev = blocks[blocks.length - 1]
    if (item.kind === 'update' && prev?.kind === 'thread' && prev.task === item.task) prev.items.push(item)
    else if (item.kind === 'update') blocks.push({ kind: 'thread', id: 't' + item.id, task: item.task, title: item.title, items: [item] })
    else blocks.push(item)
  })
  return blocks
}

/** One quiet line in the thread for something DuoTask did on a task: its ring, a verb, the task name. */
function TaskLine({ id, verb, byId, title }) {
  const row = byId[id]
  return jsxs('div', {
    className: 'dt-tline',
    children: [
      jsx(Ring, { status: row?.status || 'review', progress: row?.progress, size: 13 }, 'r'),
      verb ? jsx('span', { className: 'dt-tverb', children: verb }, 'v') : null,
      jsx(TaskLink, { id, children: row?.title || title || 'a task' }, 'l')
    ]
  })
}

function Thread({ block, byId }) {
  const row = byId[block.task]
  const title = row?.title || block.title || 'A chat'
  return jsxs('div', {
    className: 'dt-thread',
    children: [
      jsxs('button', {
        type: 'button',
        className: 'dt-thead',
        onClick: () => openTask(block.task),
        children: [jsx(Ring, { status: row?.status || 'review', progress: row?.progress, size: 12 }), jsx('span', { children: title })]
      }),
      ...block.items.map((item) =>
        item.kind === 'followup'
          ? jsxs('div', { className: 'dt-event', children: [icon('reply'), `${item.auto ? 'DuoTask followed up' : 'You followed up'}: “${firstSentence(item.text)}”`] }, item.id)
          : jsxs('div', { className: 'dt-bubble', children: [jsx(Collapse, { text: bodyOf(item.text) }), jsx(Files, { paths: item.files })] }, item.id)
      )
    ]
  })
}

function Proposal({ p, byId }) {
  const row = byId[p.task]
  const [busy, setBusy] = useState(false)
  return jsxs('div', {
    className: 'dt-ask',
    title: `${p.message}${p.reason ? `\n\nWhy: ${p.reason}` : ''}`,
    children: [
      jsx('span', { className: 'dt-askdot' }, 'd'),
      jsx('span', {
        className: 'dt-asktext',
        children: p.kind === 'new' ? `Start: ${firstSentence(p.message)}` : jsxs(Fragment, { children: ['Follow up on ', jsx(TaskLink, { id: p.task, children: row?.title || 'a task' })] })
      }, 't'),
      jsxs('button', {
        type: 'button',
        className: 'dt-btn dt-primary',
        disabled: busy,
        onClick: async () => {
          setBusy(true)
          await runProposal(p, true)
          setBusy(false)
        },
        children: [busy ? jsx(Spin, {}) : null, 'Do it']
      }, 'o'),
      jsx('button', { type: 'button', className: 'dt-btn', disabled: busy, onClick: () => dismiss(p), children: 'Dismiss' }, 'x')
    ]
  })
}

/** Your message. A reply that quotes an earlier one shows the quote as a block above your words. */
function MyBubble({ text }) {
  const lines = String(text).split('\n')
  const quote = []
  while (lines.length && lines[0].startsWith('> ')) quote.push(lines.shift().slice(2))
  while (lines.length && !lines[0].trim()) lines.shift()
  const rest = lines.join('\n')
  if (!quote.length) return jsx('div', { className: 'dt-me', children: text })
  return jsxs('div', {
    className: 'dt-me dt-me-q',
    children: [
      jsxs('span', { className: 'dt-me-quote', children: [jsx('span', { className: 'dt-me-qbar' }, 'b'), jsx('span', { children: quote.join('\n') }, 't')] }, 'q'),
      rest ? jsx('span', { children: rest }, 'r') : null
    ]
  })
}

const DuoBubble = memo(function DuoBubble({ id, text, files }) {
  return jsxs('div', {
    className: 'dt-line',
    onContextMenu: (e) => {
      e.preventDefault()
      $reply.set($reply.get()?.id === id ? null : { id, who: 'DuoTask', text })
    },
    children: [
      jsxs('div', { className: 'dt-bubble dt-duo', children: [jsx(Collapse, { text: bodyOf(text), short: true }), jsx(Files, { paths: files })] }, 'b'),
      jsx(ReplyButton, { item: { id, who: 'DuoTask', text } }, 'r')
    ]
  })
}, (a, b) => a.text === b.text && (a.files || []).join() === (b.files || []).join())

const CHIPS = ["What's ongoing?", 'What needs me?', 'Summarise today', 'What got done this week?']

function Feed({ byId, data, split }) {
  const days = useValue($feedDays)
  const feed = useQuery({ queryKey: [...KEY, 'feed', days], queryFn: () => fetchFeed(days), refetchInterval: 10000, retry: 1 })
  const items = feed.data?.items || []
  const today = data?.days?.[todayKey()]
  const state = useKey($live, today)
  const streamed = useKey($stream, today)
  const busy = Boolean(today && (state === 'working' || state === 'streaming' || state === 'starting'))
  // Keep the streamed answer on screen until the saved reply arrives, so the thread never shrinks and
  // jumps in the gap between the turn ending and the feed refreshing.
  const hold = useRef({ text: '', count: 0, at: 0 })
  if (streamed) hold.current = { text: streamed, count: items.length, at: Date.now() }
  const tail = !busy && hold.current.text && items.length === hold.current.count && Date.now() - hold.current.at < 8000 ? hold.current.text : ''
  // What you had seen when you opened the page; the "New" line stays put while you read.
  const [seen] = useState(() => Number(ctx.storage.get('seen', 0)) || 0)
  useEffect(() => {
    if (items.length) ctx.storage.set('seen', Math.max(seen, ...items.map((i) => i.at)))
  }, [items.length])
  // "New" marks what came in since your last visit, not replies you just watched arrive.
  const [opened] = useState(() => Date.now() / 1000)
  const blocks = useMemo(() => groupFeed(items, seen, opened), [items, seen, opened])
  // Like a chat app: what you might say next, from DuoTask's last answer; the starters on an empty thread.
  const lastDuo = [...items].reverse().find((i) => i.kind === 'duo' || i.kind === 'me')
  const suggestions = !items.length ? CHIPS : lastDuo?.kind === 'duo' ? nextOf(lastDuo.text) : []
  const asks = (data?.proposals || []).filter((p) => p.needs_ok)
  const end = useRef(null)

  const body = feed.isLoading
    ? jsx('div', { className: 'dt-empty', children: jsx(Spin, {}) })
    : feed.error
      ? jsxs('div', { className: 'dt-empty', children: [jsx('b', { children: 'The feed could not load' }), String(feed.error.message || feed.error)] })
      : jsxs('div', {
          className: 'dt-feed',
          children: [
            items.length ? jsx('button', { type: 'button', className: 'dt-earlier', onClick: () => $feedDays.set(days + 4), children: 'Show earlier' }) : null,
            !items.length
              ? jsxs('div', {
                  className: 'dt-empty',
                  children: [
                    jsx('div', { className: 'dt-spark', style: { fontSize: 26 }, children: icon('sparkle') }),
                    jsx('b', { children: 'Do your task, together' }),
                    'Ask DuoTask what is going on across your chats, hand it new work, or start with today\'s brief.'
                  ]
                })
              : null,
            ...blocks.map((b) => {
              if (b.kind === 'sep') return jsx('div', { className: 'dt-sep', children: b.label }, b.id)
              if (b.kind === 'new') return jsx('div', { className: 'dt-new', children: jsx('span', { children: 'New' }) }, b.id)
              if (b.kind === 'thread') return jsx(Thread, { block: b, byId }, b.id)
              if (b.kind === 'me') return jsxs('div', { className: 'dt-line dt-line-me', onContextMenu: (e) => { e.preventDefault(); $reply.set($reply.get()?.id === b.id ? null : { id: b.id, who: 'you', text: b.text }) }, children: [jsx(MyBubble, { text: b.text }, 'm'), jsx(ReplyButton, { item: { id: b.id, who: 'you', text: b.text } }, 'r')] }, b.id)
              if (b.kind === 'duo' && /^ready\.?$/i.test(b.text.trim())) return null
              if (b.kind === 'duo') return jsx(DuoBubble, { id: b.id, text: b.text, files: b.files }, b.id)
              if (b.kind === 'started') return jsx(TaskLine, { id: b.task, verb: 'Started', byId, title: b.title }, b.id)
              if (b.kind === 'followup') return jsx(TaskLine, { id: b.task, verb: b.auto ? 'Followed up on' : 'You followed up on', byId, title: b.title }, b.id)
              return null
            }),
            busy || tail
              ? jsxs('div', {
                  className: 'dt-bubble dt-duo',
                  children: [streamed || tail ? jsx(Markdown, { text: bodyOf(streamed || tail) }, 'm') : null, busy ? jsxs('div', { className: 'dt-working', children: [jsx(Spin, {}), streamed ? '' : 'Looking through your tasks…'] }, 'w') : null]
                })
              : null,
            ...asks.map((p) => jsx(Proposal, { p, byId }, p.pid)),

            jsx('div', { ref: end })
          ]
        })

  return jsxs('div', {
    className: 'dt-col',
    children: [
      jsxs('div', {
        className: 'dt-bar',
        children: [
          jsx('div', { className: 'dt-bar-title', children: 'Everything' }),
          busy ? jsx('span', { className: 'dt-icon', children: jsx(Spin, {}) }) : null,
          split ? null : jsx(IconButton, { name: 'checklist', tip: 'Show tasks', onClick: () => $view.set('tasks') })
        ]
      }),
      jsx(Scroller, { stick: true, reset: 'feed', follow: `${items.length}:${busy}:${(streamed || '').length}:${tail ? 1 : 0}`, children: body }),
      jsx(Composer, {
        placeholder: 'Message DuoTask',
        onSend: talk,
        children: jsxs(Fragment, {
          children: [
            jsx(ReplyChip, {}, 'reply'),
            jsxs('div', {
          className: 'dt-chips',
          children: [
            jsx(ScanButton, {}, 'scan'),
            ...(busy ? [] : suggestions).map((c) => jsx('button', { type: 'button', className: 'dt-chip', onClick: () => talk(c), children: c }, c))
          ]
        })
          ]
        })
      })
    ]
  })
}

/* ─── Tasks list ─────────────────────────────────────────────────────────── */

const TICK = (done) =>
  done
    ? icon('discard')
    : jsx('svg', {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        children: jsx('path', { className: 'dt-tickpath', d: 'M4.6 8.4l2.3 2.3 4.5-4.8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round' })
      })

function Row({ row, selected, words }) {
  const planning = useKey($planning, row.task.id)
  const [pop, setPop] = useState(false)
  return jsxs('div', {
    role: 'button',
    tabIndex: 0,
    className: 'dt-row' + (selected ? ' dt-on' : ''),
    onClick: () => openTask(row.task.id),
    onKeyDown: (e) => {
      if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault()
        openTask(row.task.id)
      }
    },
    children: [
      row.status === 'working'
        ? jsx(Ring, { status: row.status })
        : jsx('span', {
            className: 'dt-tick' + (pop ? ' dt-pop' : '') + (row.status === 'done' ? ' dt-isdone' : ''),
            role: 'button',
            title: row.status === 'done' || row.status === 'dropped' ? 'Reopen' : 'Mark as done',
            onClick: (event) => {
              event.stopPropagation()
              if (pop) return
              if (row.status === 'dropped') {
                toggleDropped(row.task)
                return
              }
              setPop(true)
              // Let the tick land before the row moves to Resolved.
              setTimeout(() => {
                setPop(false)
                toggleDone(row.task)
              }, 420)
            },
            children: [jsx(Ring, { status: row.status === 'dropped' ? 'review' : row.status, progress: row.progress }, 'r'), jsx('span', { className: 'dt-tickmark', children: TICK(row.status === 'done') }, 'c')]
          }),
      jsxs('div', { className: 'dt-title', children: [row.task.rank ? jsx('span', { className: 'dt-rank', title: row.task.rank_why || 'From your last scan', children: row.task.rank }, 'n') : null, ...[].concat(marked(row.title, words))] }),
      jsx('div', { className: 'dt-age', children: planning ? jsx(Spin, {}) : ago(row.task.updated_at) }),
      jsxs('div', {
        className: 'dt-sub',
        children: [
          agentName(row.task) ? jsx('span', { className: 'dt-srctag', title: row.task.cwd || '', children: [agentName(row.task), row.task.project].filter(Boolean).join(' · ') }, 'a') : null,
          jsx('span', { className: `dt-st dt-st-${row.status}`, children: row.status === 'waiting' && row.task.waiting_on ? `Waiting on ${row.task.waiting_on}` : LABEL[row.status] }, 's'),
          row.status === 'dropped' && row.task.drop_note ? ` · ${row.task.drop_note}` : row.line && row.status !== 'waiting' && row.status !== 'dropped' ? ` · ${row.line}` : ''
        ]
      }),
      row.task.rank_why && row.status !== 'done' && row.status !== 'dropped'
        ? jsx('div', { className: 'dt-next', children: `Do next: ${row.task.rank_why}` })
        : row.card.next && row.status !== 'done' && row.status !== 'dropped' ? jsx('div', { className: 'dt-next', children: `Next: ${row.card.next}` }) : null,
      jsx(Files, { paths: row.task.files })
    ]
  })
}

function Section({ name, label, rows, selected, words }) {
  const folded = useValue($settings).folded
  const open = !isFolded(name, folded)
  if (!rows.length) return null
  return jsxs(Fragment, {
    children: [
      jsxs('button', {
        type: 'button',
        className: 'dt-sec',
        'aria-expanded': open,
        onClick: () => saveSettings({ folded: { ...(folded || {}), [name]: open } }),
        children: [icon(open ? 'chevron-down' : 'chevron-right'), label, jsx('span', { className: 'dt-n', children: rows.length })]
      }),
      open ? rows.map((row) => jsx(Row, { row, selected: selected === row.task.id, words }, row.task.id)) : null
    ]
  })
}

function AddTask() {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    if (!text.trim() || busy) return
    setBusy(true)
    try {
      const id = await addTask(text)
      host.notify({ kind: 'success', message: 'Task started.' })
      setText('')
      if (id) openTask(id)
    } catch (err) {
      host.notifyError?.(err, 'Could not start the task.')
    }
    setBusy(false)
  }
  return jsxs('div', {
    className: 'dt-field',
    children: [
      icon('add'),
      jsx('input', { value: text, placeholder: 'Add a task and Hermes starts on it', onChange: (e) => setText(e.target.value), onKeyDown: (e) => e.key === 'Enter' && submit() }),
      busy ? jsx('span', { className: 'dt-icon', children: jsx(Spin, {}) }) : jsx(IconButton, { name: 'newline', tip: 'Start task', onClick: submit, disabled: !text.trim() })
    ]
  })
}

const PRIORITY = ['needs_input', 'working', 'review', 'waiting', 'stopped', 'snoozed', 'dropped']
const SECTION_LABEL = Object.fromEntries(SECTIONS)

const agentName = (t) => AGENTS[t.source] || (t.agent && t.agent !== HOME ? t.agent[0].toUpperCase() + t.agent.slice(1) : '')
const AGENT_OF = (r) => agentName(r.task) || 'Hermes'

/** The project a task belongs to: the agent's project, else its working folder's name. */
function projectOf(r) {
  if (r.task.project) return r.task.project
  const cwd = String(r.task.cwd || '').replace(/[\\/]+$/, '')
  if (!cwd || /^[A-Za-z]:[\\/]Users[\\/][^\\/]+$/i.test(cwd) || /^\/(home|Users)\/[^/]+$/.test(cwd)) return 'Other'
  if (/[\\/](AppData|\.cache|scratch)[\\/]/i.test(cwd)) return 'Other'
  return fileName(cwd)
}

/** Words of the search box; every word must appear in the title, status line, project, agent or status. */
function matcher(words) {
  const terms = String(words || '').toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length) return () => true
  return (r) => {
    const hay = `${r.title} ${r.line} ${r.task.title} ${projectOf(r)} ${AGENT_OF(r)} ${LABEL[r.status]}`.toLowerCase()
    return terms.every((t) => hay.includes(t))
  }
}

/** Filter chips: statuses, agents and projects. Within a kind any chip matches; across kinds all must. */
function chipMatch(chips) {
  const kinds = { st: [], ag: [], pr: [] }
  ;(chips || []).forEach((c) => {
    const [kind, value] = String(c).split(':')
    if (kinds[kind]) kinds[kind].push(value)
  })
  return (r) =>
    (!kinds.st.length || kinds.st.includes(r.status === 'needs_input' ? 'needs' : r.status)) &&
    (!kinds.ag.length || kinds.ag.includes(AGENT_OF(r))) &&
    (!kinds.pr.length || kinds.pr.includes(projectOf(r)))
}

/** The list's sections as [name, label, rows]. Ready for review gets its own (folded) section so the
 *  top of the list is what needs you or is still moving; a scanned task stays up top whatever its status. */
function groupsOf(all, opts = {}) {
  const sort = opts.sort || 'priority'
  const hidden = opts.hidden || []
  const keep = (r) => !hidden.includes(r.status) && matcher(opts.words)(r) && chipMatch(opts.chips)(r)
  const recent = (a, b) => b.task.updated_at - a.task.updated_at
  const ranked = (r) => (r.task.rank ? r.task.rank : 999)
  const order = sort === 'recent' ? recent : (a, b) => ranked(a) - ranked(b) || PRIORITY.indexOf(a.status) - PRIORITY.indexOf(b.status) || recent(a, b)
  const live = (r) => r.status !== 'done' && r.status !== 'dropped'
  const open = all.filter((r) => live(r) && keep(r)).sort(order)
  const done = all.filter((r) => r.status === 'done' && keep(r)).sort(recent)
  const dropped = all.filter((r) => r.status === 'dropped' && keep(r)).sort(recent)
  if (sort === 'status')
    return [...PRIORITY.map((st) => [st, SECTION_LABEL[st], all.filter((r) => r.status === st && keep(r)).sort(order)]), ['done', 'Resolved', done]]
  if (opts.group === 'project' || opts.group === 'agent') {
    const key = opts.group === 'project' ? projectOf : AGENT_OF
    const names = [...new Set(open.map(key))].sort((x, y) => (x === 'Other') - (y === 'Other') || x.localeCompare(y))
    return [...names.map((n) => [`${opts.group}:${n}`, n, open.filter((r) => key(r) === n)]), ...(dropped.length ? [['dropped', 'Dropped', dropped]] : []), ['done', 'Resolved', done]]
  }
  const later = (r) => r.status === 'review' && !r.task.rank
  return [['important', 'Important', open.filter((r) => !later(r))], ['review', 'Ready for review', open.filter(later)], ...(dropped.length ? [['dropped', 'Dropped', dropped]] : []), ['done', 'Resolved', done]]
}

const FOLDED = { review: true, done: true, snoozed: true, stopped: true, dropped: true }
const isFolded = (name, folded) => (name in (folded || {}) ? folded[name] : Boolean(FOLDED[name]))

/** Highlight the search words in a title. */
function marked(text, words) {
  const terms = String(words || '').toLowerCase().split(/\s+/).filter((t) => t.length > 1)
  if (!terms.length) return text
  const re = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'ig')
  return String(text).split(re).map((part, i) => (i % 2 ? jsx('mark', { className: 'dt-hit', children: part }, i) : part))
}

/** Filter chips under the tabs: what needs you and what's moving, then agents and projects that have tasks. */
function Chips({ all }) {
  const s = useValue($settings)
  const on = s.chips || []
  const flip = (c) => saveSettings({ chips: on.includes(c) ? on.filter((x) => x !== c) : [...on, c] })
  const open = all.filter((r) => r.status !== 'done')
  const count = (fn) => open.filter(fn).length
  const agents = [...new Set(open.map(AGENT_OF))]
  const projects = [...new Set(open.map(projectOf))].filter((n) => n !== 'Other')
  const chip = (c, label, n) =>
    !n && !on.includes(c) ? null : jsxs('button', { type: 'button', className: 'dt-fchip' + (on.includes(c) ? ' dt-on' : ''), onClick: () => flip(c), children: [label, n ? jsx('span', { children: n }, 'n') : null] }, c)
  const list = [
    chip('st:needs', 'Needs me', count((r) => r.status === 'needs_input')),
    chip('st:working', 'Working', count((r) => r.status === 'working')),
    chip('st:waiting', 'Waiting', count((r) => r.status === 'waiting')),
    chip('st:review', 'To review', count((r) => r.status === 'review')),
    ...(agents.length > 1 ? agents.map((a) => chip(`ag:${a}`, a, count((r) => AGENT_OF(r) === a))) : []),
    ...projects.sort((x, y) => count((r) => projectOf(r) === y) - count((r) => projectOf(r) === x)).slice(0, 8).map((n) => chip(`pr:${n}`, n, count((r) => projectOf(r) === n)))
  ]
  return jsxs('div', {
    className: 'dt-fchips',
    children: [...list, on.length ? jsx('button', { type: 'button', className: 'dt-fclear', onClick: () => saveSettings({ chips: [] }), children: 'Clear' }, 'clear') : null]
  })
}

function FilterMenu() {
  const s = useValue($settings)
  const [open, setOpen] = useState(false)
  const [sub, setSub] = useState(false)
  const box = useRef(null)
  const hidden = s.hidden || []
  useEffect(() => {
    if (!open) return undefined
    const close = (e) => {
      if (!box.current?.contains(e.target)) {
        setOpen(false)
        setSub(false)
      }
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [open])
  const item = (key, label, on, onClick, tail) =>
    jsxs('button', { type: 'button', className: 'dt-mi', onClick, children: [jsx('span', { children: label }, 'l'), on ? jsx('span', { className: 'dt-mcheck', children: icon('check') }, 'c') : null, tail || null] }, key)
  const flip = (st) => saveSettings({ hidden: hidden.includes(st) ? hidden.filter((x) => x !== st) : [...hidden, st] })
  return jsxs('div', {
    className: 'dt-menuwrap',
    ref: box,
    children: [
      jsx(IconButton, { name: 'filter', tip: 'Sort and filter', on: open || hidden.length > 0, onClick: () => setOpen(!open) }, 'b'),
      open
        ? jsxs(
            'div',
            {
              className: 'dt-menu',
              children: [
                jsx('div', { className: 'dt-mh', children: 'Sort by' }, 'h1'),
                ...[['priority', 'Priority'], ['recent', 'Recent'], ['status', 'Status']].map(([k, l]) => item(k, l, (s.sort || 'priority') === k, () => saveSettings({ sort: k }))),
                jsx('div', { className: 'dt-msep' }, 's0'),
                jsx('div', { className: 'dt-mh', children: 'Group by' }, 'hg'),
                ...[['none', 'Status'], ['project', 'Project'], ['agent', 'Agent']].map(([k, l]) => item('g' + k, l, (s.group || 'none') === k, () => saveSettings({ group: k }))),
                jsx('div', { className: 'dt-msep' }, 's'),
                jsx('div', { className: 'dt-mh', children: 'Filter by' }, 'h2'),
                item('status', hidden.length ? `Status · ${hidden.length} hidden` : 'Status', false, () => setSub(!sub), icon(sub ? 'chevron-down' : 'chevron-right')),
                sub ? jsx('div', { className: 'dt-msub', children: [...PRIORITY, 'done'].map((st) => item(st, LABEL[st], !hidden.includes(st), () => flip(st))) }, 'sub') : null,
                hidden.length ? item('all', 'Show every status', false, () => saveSettings({ hidden: [] })) : null
              ]
            },
            'm'
          )
        : null
    ]
  })
}

function Suggested({ data, byId }) {
  const list = (data?.proposals || []).filter((p) => p.needs_ok)
  if (!list.length)
    return jsxs('div', { className: 'dt-empty', children: [icon('lightbulb', { style: { fontSize: 24 } }), jsx('b', { children: 'No suggestions' }), 'DuoTask adds them as it finds work it can do: new tasks to start, and follow-ups that need your OK.'] })
  return jsx('div', { className: 'dt-feed', style: { padding: '8px 4px' }, children: list.map((p) => jsx(Proposal, { p, byId }, p.pid)) })
}

function Scheduled() {
  const s = useValue($settings)
  const jobs = useQuery({ queryKey: [...KEY, 'scheduled'], queryFn: () => rest('/scheduled'), refetchInterval: 60000, retry: 0 })
  const rows = [
    ...(s.brief ? [{ id: 'brief', name: 'Morning brief', when: `Every day at ${s.briefAt}`, note: 'Opens the day in Everything with what needs you.', mine: true }] : []),
    ...(jobs.data?.jobs || []).map((j) => ({ id: j.id, name: j.name, when: j.schedule, note: j.next ? `Next ${new Date(j.next * 1000).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : j.enabled ? '' : 'Paused' }))
  ]
  if (!rows.length) return jsxs('div', { className: 'dt-empty', children: [icon('calendar', { style: { fontSize: 24 } }), jsx('b', { children: 'Nothing scheduled' }), 'Turn on the morning brief in Settings, or ask DuoTask to do something every week.'] })
  return jsx('div', {
    children: rows.map((r) =>
      jsxs('div', { className: 'dt-row', style: { cursor: 'default' }, children: [jsx('span', { className: 'dt-spark', children: icon(r.mine ? 'sparkle' : 'clock') }, 'i'), jsx('div', { className: 'dt-title', children: r.name }, 't'), jsx('div', { className: 'dt-age' }, 'a'), jsx('div', { className: 'dt-sub', children: [r.when, r.note ? ` · ${r.note}` : ''].join('') }, 's')] }, r.id)
    )
  })
}

function TaskList({ all, groups, data, byId, loading, error, backend, onStep }) {
  const tab = useValue($tab)
  const query = useValue($query)
  const selected = useValue($selected)
  const [searching, setSearching] = useState(false)
  const suggested = (data?.proposals || []).filter((p) => p.needs_ok).length
  const shown = groups.reduce((n, g) => n + g[2].length, 0)
  const body =
    tab === 'suggested'
      ? jsx(Suggested, { data, byId })
      : tab === 'scheduled'
        ? jsx(Scheduled, {})
        : loading && !all.length
          ? jsx('div', { className: 'dt-empty', children: jsx(Spin, {}) })
          : error && !all.length
            ? jsxs('div', { className: 'dt-empty', children: [jsx('b', { children: 'Could not read your chats' }), String(error.message || error)] })
            : !shown
              ? jsxs('div', { className: 'dt-empty', children: [jsx('b', { children: query ? 'No tasks match' : 'No tasks here' }), 'Add a task above, or start a chat.'] })
              : groups.map(([name, label, list]) => jsx(Section, { name, label, rows: list, selected, words: query }, name))
  return jsxs('div', {
    className: 'dt-col',
    children: [
      jsxs('div', {
        className: 'dt-head',
        children: [
          jsx('div', { className: 'dt-h1', children: 'Tasks' }),
          jsx(ScanButton, {}),
          jsx(FilterMenu, {}),
          jsx(IconButton, { name: 'search', tip: 'Search tasks', on: searching, onClick: () => { setSearching(!searching); if (searching) $query.set('') } })
        ]
      }),
      jsx('div', {
        className: 'dt-tabs',
        children: [['all', 'All'], ['suggested', 'Suggested'], ['scheduled', 'Scheduled']].map(([name, label]) =>
          jsxs('button', { type: 'button', className: 'dt-tab' + (tab === name ? ' dt-on' : ''), onClick: () => $tab.set(name), children: [label, name === 'suggested' && suggested ? jsx('span', { className: 'dt-n', children: suggested }) : null] }, name)
        )
      }),
      searching || query
        ? jsxs('div', {
            className: 'dt-field',
            children: [
              icon('search'),
              jsx('input', {
                autoFocus: true,
                value: query,
                placeholder: 'Search title, project, agent or status… ↑↓ to pick',
                onChange: (e) => $query.set(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault()
                    onStep(e.key === 'ArrowDown' ? 1 : -1)
                  } else if (e.key === 'Escape') {
                    $query.set('')
                    setSearching(false)
                  }
                }
              }),
              query ? jsx('span', { className: 'dt-hits', children: `${shown} found` }) : null
            ]
          })
        : null,
      tab === 'all' && all.length ? jsx(Chips, { all }) : null,
      tab === 'all' ? jsx(AddTask, {}) : null,
      tab === 'all' ? jsx(SourcePrompt, {}) : null,
      backend === false
        ? jsxs('div', { className: 'dt-note', children: ['DuoTask isn’t turned on for this agent. Run ', jsx('code', { children: 'hermes -p <agent> plugins install duotask --enable' }), ' (leave out -p for your main agent) and restart the gateway.'] })
        : null,
      jsx('div', { className: 'dt-scroll', children: body })
    ]
  })
}

/* ─── Task panel ─────────────────────────────────────────────────────────── */

function PlanSteps({ row, steps, latest, working }) {
  const [open, setOpen] = useState(false)
  useEffect(() => setOpen(false), [row.task.id])
  const done = steps.filter((s) => s.done)
  const todo = steps.filter((s) => !s.done)
  const current = row.status === 'working' || row.status === 'needs_input' ? todo[0] || done[done.length - 1] : done[done.length - 1] || todo[0]
  const earlier = done.filter((s) => s !== current)
  const later = todo.filter((s) => s !== current)
  const stepRow = (s, cls, glyph) => jsxs('div', { className: `dt-step ${cls}`, children: [glyph, s.name] }, s.name + cls)
  return jsxs('div', {
    className: 'dt-steps',
    children: [
      earlier.length
        ? jsxs('button', { type: 'button', className: 'dt-earlier', onClick: () => setOpen(!open), children: [icon(open ? 'chevron-down' : 'chevron-right'), `${earlier.length} earlier step${earlier.length === 1 ? '' : 's'} · What Hermes did`] })
        : null,
      open ? earlier.map((s) => stepRow(s, 'dt-done', icon('pass'))) : null,
      current ? stepRow(current, 'dt-cur', working ? jsx(Spin, {}) : current.done ? icon('pass-filled') : icon('circle-large-outline')) : null,
      latest ? jsxs('div', { className: 'dt-bubble', children: [jsx(Collapse, { text: bodyOf(latest) }), jsx(Files, { paths: row.task.files })] }) : null,
      later.map((s) => stepRow(s, 'dt-todo', icon('circle-large-outline')))
    ]
  })
}

function Overview({ row }) {
  const planning = useKey($planning, row.task.id)
  const working = row.status === 'working'
  const steps = row.card.steps.length ? row.card.steps : (row.task.asks || []).slice(-5).map((a, i, list) => ({ name: firstSentence(a).slice(0, 80), done: i < list.length - 1 || row.status === 'review' }))
  return jsxs('div', {
    className: 'dt-inner',
    children: [
      jsx('h1', { className: 'dt-dh', children: row.title }),
      row.card.summary ? jsx('p', { className: 'dt-sum', children: row.card.summary }) : planning ? jsxs('p', { className: 'dt-sum', children: [jsx(Spin, {}), ' Writing the plan card…'] }) : null,
      jsxs('div', {
        className: 'dt-meta',
        children: [
          jsx('span', { className: `dt-st dt-st-${row.status}`, children: row.status === 'waiting' && row.task.waiting_on ? `Waiting on ${row.task.waiting_on}` : LABEL[row.status] }),
          '·',
          jsx('span', { children: `Updated ${agoLong(row.task.updated_at)}` }),
          '·',
          AGENTS[row.task.source]
            ? jsx(CopyResume, { row })
            : jsxs('button', { type: 'button', className: 'dt-openlink', title: 'Open this chat in Hermes', onClick: () => openChat(row.task.id), children: [icon('link-external'), 'Open chat'] }),
          row.task.cwd ? jsxs(Fragment, { children: ['·', jsx('span', { title: row.task.cwd, children: fileName(row.task.cwd) })] }) : null
        ]
      }),
      row.card.goal ? jsxs('p', { className: 'dt-goal', children: [jsx('b', { children: 'Goal' }), row.card.goal] }) : null,
      row.card.note ? jsxs('p', { className: 'dt-goal', children: [jsx('b', { children: 'Note' }), row.card.note] }) : null,
      jsx(PlanSteps, { row, steps, latest: working ? '' : row.task.last_reply, working }),
      jsx(Decision, { row }),
      working ? jsxs('div', { className: 'dt-working', children: [jsx(Spin, {}), row.line] }) : null,
      jsx('div', {
        className: 'dt-actions',
        children:
          row.status === 'done'
            ? jsxs('button', { type: 'button', className: 'dt-btn', onClick: () => toggleDone(row.task), children: [icon('issue-reopened'), 'Reopen'] })
            : row.status === 'dropped'
              ? jsxs('button', { type: 'button', className: 'dt-btn', onClick: () => toggleDropped(row.task), children: [icon('issue-reopened'), 'Move back to my tasks'] })
              : working
              ? null
              : jsxs('button', { type: 'button', className: 'dt-btn', onClick: () => toggleDone(row.task), children: [icon('check'), 'Mark as done'] })
      })
    ]
  })
}

/** The question a task is waiting on, as a card with two answers. "Not yet" and × hide it until the chat moves. */
function Decision({ row }) {
  const ask = row.task.plan_fresh ? row.task.plan?.ask : null
  const key = `asked:${row.task.id}`
  const [hidden, setHidden] = useState(() => ctx.storage.get(key, '') === row.task.revision)
  const [busy, setBusy] = useState(false)
  useEffect(() => setHidden(ctx.storage.get(key, '') === row.task.revision), [row.task.id, row.task.revision])
  if (row.status !== 'needs_input' || hidden || AGENTS[row.task.source]) return null
  const question = ask?.question || row.card.line
  if (!question) return null
  const hide = () => {
    ctx.storage.set(key, row.task.revision)
    setHidden(true)
  }
  return jsxs('div', {
    className: 'dt-decide',
    children: [
      jsxs('div', { className: 'dt-decide-head', children: [jsx('b', { children: question }, 'q'), jsx(IconButton, { name: 'close', tip: 'Hide', onClick: hide }, 'x')] }, 'h'),
      ask?.why ? jsx('p', { children: ask.why }, 'w') : null,
      jsxs('div', {
        className: 'dt-decide-btns',
        children: [
          jsx('button', { type: 'button', className: 'dt-btn', disabled: busy, onClick: hide, children: ask?.no || 'Not yet' }, 'n'),
          jsx('button', {
            type: 'button',
            className: 'dt-btn',
            disabled: busy,
            onClick: async () => {
              setBusy(true)
              await reply(row.task, ask?.yes ? `${ask.yes}.` : 'Yes, go ahead.')
              setBusy(false)
            },
            children: busy ? jsx(Spin, {}) : ask?.yes || 'Yes, go ahead'
          }, 'y')
        ]
      }, 'b')
    ]
  })
}

function ChatView({ row }) {
  const stream = useKey($stream, row.task.id)
  const working = row.status === 'working'
  const query = useQuery({ queryKey: [...KEY, 'task', row.task.id, row.task.revision], queryFn: () => fetchTask(row.task.id), refetchInterval: working ? 4000 : false, retry: 0 })
  const end = useRef(null)
  const steps = query.data?.steps || []
  return jsxs('div', {
    className: 'dt-feed',
    children: [
      query.isLoading ? jsx('div', { className: 'dt-empty', children: jsx(Spin, {}) }) : null,
      query.error ? jsx('div', { className: 'dt-note', children: 'The conversation could not load. Use Open in Hermes from the bar above.' }) : null,
      ...steps.map((s, i) =>
        s.role === 'user'
          ? jsx('div', { className: 'dt-me', children: s.text }, i)
          : jsxs('div', { className: 'dt-bubble', children: [jsx(Collapse, { text: bodyOf(s.text), open: i === steps.length - 1 }), jsx(Files, { paths: s.text.match(/MEDIA:\S.*$/gm)?.map((m) => m.slice(6).trim()) })] }, i)
      ),
      working ? jsxs('div', { className: 'dt-bubble', children: [stream ? jsx(Markdown, { text: bodyOf(stream) }) : null, jsxs('div', { className: 'dt-working', children: [jsx(Spin, {}), stream ? '' : row.line] })] }) : null,
      steps.length ? jsx(Decision, { row }) : null,
      jsx('div', { ref: end })
    ]
  })
}

/** Overview/Chat switch: one small card tucked above the reply box. It previews the other view (the task's
 *  ring and a summary line, or a chat bubble) and names it on hover. */
/** A scroll area that stays pinned to the newest content while you are at the bottom, and offers a
 *  "Jump to latest" button whenever you are not (after scrolling up, or when the view lands at the top). */
function Scroller({ children, stick, reset, follow }) {
  const box = useRef(null)
  const pinned = useRef(Boolean(stick))
  const last = useRef(0)
  const intent = useRef(0)
  const [away, setAway] = useState(false)
  const toBottom = (smooth) => {
    const el = box.current
    if (!el) return
    pinned.current = true
    setAway(false)
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
    last.current = el.scrollTop
    // Markdown and images settle a frame later; land on the real bottom.
    requestAnimationFrame(() => {
      const now = box.current
      if (!now || !pinned.current || smooth) return
      now.scrollTop = now.scrollHeight
      last.current = now.scrollTop
    })
  }
  const onScroll = () => {
    const el = box.current
    if (!el) return
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight
    // Only you scrolling up lets go of the bottom. Content shrinking, a reply being swapped in or the
    // page clamping its scroll never does, so a new message can't leave you stranded higher up.
    const yours = Date.now() - intent.current < 1200
    if (gap < 80) pinned.current = true
    else if (yours && el.scrollTop < last.current - 2) pinned.current = false
    last.current = el.scrollTop
    setAway((stick ? !pinned.current : true) && gap > 160)
  }
  const mark = () => {
    intent.current = Date.now()
  }
  useEffect(() => {
    pinned.current = Boolean(stick)
    if (stick) toBottom(false)
    else onScroll()
  }, [reset])
  useEffect(() => {
    if (pinned.current && stick) toBottom(false)
    else onScroll()
  }, [follow])
  useEffect(() => {
    const el = box.current
    if (!el || typeof ResizeObserver !== 'function') return undefined
    const watch = new ResizeObserver(() => (pinned.current && stick ? toBottom(false) : onScroll()))
    watch.observe(el) // the box itself shrinks when suggestion buttons appear under it
    Array.from(el.children).forEach((child) => watch.observe(child))
    return () => watch.disconnect()
  })
  useEffect(() => {
    if (!stick) return undefined
    // Coming back to the window after a reply landed: show it, as a chat app does.
    const back = () => document.visibilityState === 'visible' && pinned.current && toBottom(false)
    document.addEventListener('visibilitychange', back)
    window.addEventListener('focus', back)
    return () => {
      document.removeEventListener('visibilitychange', back)
      window.removeEventListener('focus', back)
    }
  }, [stick])
  return jsxs('div', {
    className: 'dt-scrollwrap',
    children: [
      jsx('div', { ref: box, className: 'dt-detail', onScroll, onWheel: mark, onTouchMove: mark, onPointerDown: mark, onKeyDown: mark, tabIndex: -1, children }, 'b'),
      away
        ? jsx('button', { type: 'button', className: 'dt-jump', title: 'Jump to latest', 'aria-label': 'Jump to latest', onClick: () => toBottom(true), children: icon('arrow-down') }, 'j')
        : null
    ]
  })
}

function CopyResume({ row }) {
  const [copied, setCopied] = useState(false)
  return jsxs('button', {
    type: 'button',
    className: 'dt-openlink',
    title: `${row.task.resume}\nRun it in ${row.task.cwd || 'the project folder'} to continue in ${AGENTS[row.task.source]}`,
    onClick: async () => {
      await navigator.clipboard?.writeText(row.task.resume)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    },
    children: [icon(copied ? 'check' : 'copy'), copied ? 'Copied' : `Copy ${AGENTS[row.task.source]} resume command`]
  })
}

function ModeToggle({ row, mode }) {
  const chat = mode === 'chat'
  return jsxs('button', {
    type: 'button',
    className: 'dt-flip',
    'aria-label': chat ? 'Show overview' : 'Show chat',
    onClick: () => $mode.set(chat ? 'overview' : 'chat'),
    children: [
      jsx('span', {
        className: 'dt-flip-card',
        children: [
          jsx('span', { className: 'dt-flip-glyph', children: chat ? jsx(Ring, { status: row.status, progress: row.progress, size: 11 }) : icon('comment') }, 'g'),
          jsxs('span', { className: 'dt-flip-lines', children: [jsx('i', {}, 'a'), jsx('i', {}, 'b')] }, 'l')
        ]
      }, 'c'),
      jsx('span', { className: 'dt-flip-label', children: chat ? 'Show overview' : 'Show chat' }, 't')
    ]
  })
}

function TaskPanel({ row, index, total, onStep, narrow }) {
  const mode = useValue($mode)
  const streamed = useKey($stream, row.task.id)
  return jsxs('div', {
    className: 'dt-col',
    style: { borderLeft: narrow ? 0 : '1px solid var(--dtp-line)' },
    children: [
      jsxs('div', {
        className: 'dt-bar',
        children: [
          jsx(IconButton, { name: narrow ? 'arrow-left' : 'close', tip: narrow ? 'Back' : 'Close', onClick: () => $selected.set(null) }),
          jsxs('div', { className: 'dt-bar-title', children: mode === 'chat' ? [jsx(Ring, { status: row.status, progress: row.progress }, 'r'), row.title] : [] }),
          index >= 0 ? jsx('span', { className: 'dt-count', children: `${index + 1} of ${total}` }) : null,
          jsx(IconButton, { name: 'chevron-left', tip: 'Previous task (k)', disabled: index <= 0, onClick: () => onStep(-1) }),
          jsx(IconButton, { name: 'chevron-right', tip: 'Next task (j)', disabled: index < 0 || index >= total - 1, onClick: () => onStep(1) }),
          AGENTS[row.task.source] ? null : jsx(IconButton, { name: 'link-external', tip: 'Open in Hermes', onClick: () => openChat(row.task.id) }),
          row.status === 'dropped'
            ? jsx(IconButton, { name: 'issue-reopened', tip: 'Move back to my tasks', on: true, onClick: () => toggleDropped(row.task) })
            : jsx(IconButton, { name: row.status === 'done' ? 'issue-reopened' : 'check', tip: row.status === 'done' ? 'Reopen' : 'Mark as done', on: row.status === 'done', onClick: () => toggleDone(row.task) })
        ]
      }),
      jsx(Scroller, {
        stick: mode === 'chat',
        reset: `${row.task.id}:${mode}`,
        follow: `${row.task.revision}:${(streamed || '').length}`,
        children: mode === 'chat' ? jsx(ChatView, { row }) : jsx(Overview, { row })
      }),
      AGENTS[row.task.source]
        ? jsxs('div', {
            className: 'dt-compose',
            children: [
              jsx('div', { className: 'dt-modes', children: jsx(ModeToggle, { row, mode }) }, 'm'),
              jsxs('div', { className: 'dt-readonly', children: [icon('lock'), `Read-only. Continue this in ${AGENTS[row.task.source]}: `, jsx(CopyResume, { row }, 'c')] }, 'r')
            ]
          }, row.task.id)
        : jsx(Composer, {
            placeholder: 'Reply to task',
            onSend: (text) => reply(row.task, text),
            children: jsx('div', { className: 'dt-modes', children: jsx(ModeToggle, { row, mode }) })
          }, row.task.id)
    ]
  })
}

/* ─── Page ───────────────────────────────────────────────────────────────── */

function Page() {
  useStyle()
  const settings = useValue($settings)
  const view = useValue($view)
  const query = useValue($query)
  const selected = useValue($selected)
  const pending = useValue($pending)
  const live = useValue($live)
  const viewport = useValue(host.state.viewport)
  const box = useRef(null)
  const [width, setWidth] = useState(1400)
  useEffect(() => {
    const el = box.current
    if (!el || typeof ResizeObserver !== 'function') return undefined
    const watch = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)))
    watch.observe(el)
    return () => watch.disconnect()
  }, [])
  const narrow = Boolean(viewport?.narrow) || width < 900

  const tasks = useQuery({ queryKey: [...KEY, 'tasks', settings.days], queryFn: () => fetchTasks(settings.days), refetchInterval: 8000, retry: 1 })
  const list = tasks.data?.tasks || []
  const all = useMemo(() => list.map((t) => rowOf(t, { live, pending })), [list, live, pending])
  const byId = useMemo(() => Object.fromEntries(all.map((r) => [r.task.id, r])), [all])

  useEffect(() => {
    if (!all.length) return
    announce(all)
    wantPlans(all)
  }, [all, settings.ai])

  useEffect(() => {
    autoProposals(tasks.data?.proposals)
  }, [tasks.data?.proposals, settings.follow])

  const counts = {
    all: all.filter((r) => r.status !== 'done').length,
    needs: all.filter((r) => r.status === 'needs_input').length,
    done: all.filter((r) => r.status === 'done').length
  }

  const groups = groupsOf(all, view === 'tasks' ? { sort: settings.sort, group: settings.group, hidden: settings.hidden, chips: settings.chips, words: query } : { sort: settings.sort })
  // j/k and ↑↓ walk what you can see: folded sections are skipped.
  const ordered = groups.filter((g) => !isFolded(g[0], settings.folded)).flatMap((g) => g[2])
  const index = ordered.findIndex((r) => r.task.id === selected)
  const current = selected ? byId[selected] || null : null

  const step = (delta) => {
    const next = index < 0 ? ordered[delta > 0 ? 0 : ordered.length - 1] : ordered[index + delta]
    if (next) openTask(next.task.id)
  }

  useEffect(() => {
    const onKey = (e) => {
      const t = e.target
      if (e.ctrlKey || e.metaKey || e.altKey) return
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      if (e.key === 'j') step(1)
      else if (e.key === 'k') step(-1)
      else if (e.key === 'Escape' && $reply.get()) $reply.set(null)
      else if (e.key === 'Escape' && $selected.get()) $selected.set(null)
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const backend = tasks.error ? false : tasks.data ? true : undefined
  const main =
    view === 'tasks'
      ? jsx(TaskList, { all, groups, data: tasks.data, byId, loading: tasks.isLoading, error: tasks.error, backend, onStep: step })
      : jsx(Feed, { byId, data: tasks.data, split: Boolean(current) })
  const panel = current ? jsx(TaskPanel, { row: current, index, total: ordered.length, onStep: step, narrow }) : null

  if (narrow) return jsx('div', { ref: box, className: 'dt-page dt-narrow h-full', children: panel || main })
  return jsxs('div', {
    ref: box,
    className: 'dt-page h-full' + (panel ? ' dt-split' : '') + (panel && width < 1250 ? ' dt-tight' : ''),
    children: [jsx(Nav, { rows: all, counts }), main, panel]
  })
}

/* ─── Registration ───────────────────────────────────────────────────────── */

export const internals = { excerpt, quoted, projectOf, chipMatch, isFolded, css: CSS, atoms: { $view, $selected, $mode, $tab }, statusOf, cardOf, lineOf, rowOf, parseCard, firstSentence, fileKind, groupFeed, todayKey, briefDue, bodyOf, groupsOf }

export default {
  id: ID,
  name: 'DuoTask',
  register(context) {
    ctx = context
    load()

    const mark = (kind) => (event) => {
      if (!event?.session_id) return
      put($pending, stored(event.session_id), kind)
      refresh()
    }
    const clear = (event) => {
      if (event?.session_id) put($pending, stored(event.session_id), undefined)
    }
    ctx.onEvent('approval.request', mark('approval'))
    ctx.onEvent('clarify.request', mark('clarify'))
    ;['approval.settled', 'clarify.settled', 'approval.cancelled'].forEach((type) => ctx.onEvent(type, clear))
    ctx.onEvent('message.start', (event) => {
      if (!event?.session_id) return
      const id = stored(event.session_id)
      clear(event)
      put($live, id, 'working')
      put($stream, id, '')
    })
    ctx.onEvent('message.delta', (event) => {
      const text = event?.payload?.text
      if (!event?.session_id || typeof text !== 'string') return
      const id = stored(event.session_id)
      if ($stream.get()[id] === undefined) return
      put($stream, id, ($stream.get()[id] + text).slice(-20000))
    })
    ctx.onEvent('message.complete', (event) => {
      if (event?.session_id) {
        const id = stored(event.session_id)
        put($live, id, 'idle')
        put($stream, id, undefined)
        if (briefing.has(id)) {
          briefing.delete(id)
          $scanning.set(false)
          ctx.os?.notify?.({ title: 'Your brief is ready · DuoTask', body: 'What needs you, what is ready and what to do next.', activate: ROUTE })
        }
      }
      setTimeout(refresh, 600)
    })
    ctx.onEvent('plugin.duotask.changed', () => refresh())
    $reply.set(null)

    const tick = () => {
      runBrief(false)
      const data = queryClient.getQueryData([...KEY, 'tasks', $settings.get().days])
      if (data) autoProposals(data.proposals)
      else rest('/tasks?days=1&limit=1').then((d) => autoProposals(d.proposals), () => null)
    }
    ctx.setTimeout(syncRoutine, 1500)
    ctx.setTimeout(unhideOldChats, 2200)
    ctx.setTimeout(tick, 5000)
    ctx.setInterval(tick, 60000)

    ctx.registerMany([
      { id: 'page', area: ROUTES_AREA, data: { path: ROUTE }, render: () => jsx(Page, {}) },
      { id: 'nav', area: SIDEBAR_NAV_AREA, data: { path: ROUTE, label: 'DuoTask', codicon: 'checklist' } },
      { id: 'open', area: PALETTE_AREA, data: { id: 'duotask.open', label: 'DuoTask: Open', keywords: ['tasks', 'todo', 'brief', 'duo'], run: () => host.navigate(ROUTE) } },
      { id: 'brief', area: PALETTE_AREA, data: { id: 'duotask.brief', label: 'DuoTask: Scan now', keywords: ['brief', 'scan', 'summary', 'what next'], run: () => { host.navigate(ROUTE); runScan() } } }
    ])
  }
}
