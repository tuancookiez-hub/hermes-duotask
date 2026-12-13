/**
 * DuoTask — Desktop plugin
 *
 * A Claude Duet-style Tasks page for Hermes Desktop. Every recent chat becomes a task with a plain
 * status (Working, Needs input, Ready for review, Stopped, Done) and a one-line "where it's at". Pick a
 * task to see its summary, the earlier steps, the latest reply, and a Reply to task box that sends
 * straight into that chat.
 *
 * Surfaces: ROUTES_AREA page at /duotask, SIDEBAR_NAV_AREA rail button, PALETTE_AREA command.
 * Reads: the package's own backend (GET /tasks, GET /task, read-only over state.db), falling back to
 * the session.list RPC when the backend is not loaded; host.state.busyBySession; approval.request
 * and clarify.request events. Writes: ctx.storage (done marks, seen marks, cached summaries,
 * settings); session.resume + prompt.submit when you reply; session.create + prompt.submit when you
 * add a task. AI summaries are optional llm.oneshot calls, one per changed chat.
 *
 * Authoring rules: no JSX (the file loads uncompiled); import only @hermes/plugin-sdk, react and
 * react/jsx-runtime; colours come from theme variables.
 */

import { jsx, jsxs, Fragment } from 'react/jsx-runtime'
import { useEffect, useMemo, useRef, useState } from 'react'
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
const SUMMARY_LIMIT = 24
const SUMMARY_PARALLEL = 2

const LABEL = {
  working: 'Working',
  needs_input: 'Needs input',
  review: 'Ready for review',
  stopped: 'Stopped',
  done: 'Done'
}

const SECTIONS = [
  ['needs_input', 'Needs you'],
  ['working', 'Working'],
  ['review', 'Ready for review'],
  ['stopped', 'Stopped']
]

const TABS = [
  ['all', 'All'],
  ['needs', 'Needs you'],
  ['working', 'Working'],
  ['done', 'Done']
]

let ctx = null

/* ─── Plugin-local state ─────────────────────────────────────────────────── */

const $settings = atom({ ai: true, days: 7, notify: true })
const $stream = atom({}) // runtime session id → text streamed so far this turn
const $working = atom({}) // runtime session id → true between message.start and message.complete
const $alias = atom({}) // stored session id → runtime id this window attached with
const EVERYTHING = '__everything__'
const runtime = (id) => $alias.get()[id] || id
const $seen = atom({}) // id → revision last opened
const $ai = atom({}) // id → { rev, title, line, summary, needs }
const $pending = atom({}) // runtime session id → 'approval' | 'clarify'
const $selected = atom(null)
const $tab = atom('all')
const $query = atom('')
const $busyAi = atom({}) // id → true while a summary is being written

function load() {
  const read = (key, fallback) => {
    try {
      return ctx.storage.get(key, fallback) ?? fallback
    } catch {
      return fallback
    }
  }
  $settings.set({ ...$settings.get(), ...read('settings', {}) })
  $seen.set(read('seen', {}))
  $ai.set(read('ai', {}))
}

function save(key, store, value) {
  store.set(value)
  try {
    ctx.storage.set(key, value)
  } catch {
    // Storage is a convenience; the page still works without it.
  }
}

const patch = (key, store, id, value) => {
  const next = { ...store.get() }
  if (value === undefined) delete next[id]
  else next[id] = value
  save(key, store, next)
}

/* ─── Data ───────────────────────────────────────────────────────────────── */

const unwrap = (result) => (result && typeof result === 'object' && 'result' in result && !('ok' in result) ? result.result : result)

async function fetchTasks(days) {
  try {
    const result = await ctx.rest(`/tasks?days=${days}&limit=80`, { timeoutMs: 15000 })
    if (result && result.ok) return { tasks: result.tasks, now: result.now, backend: true }
    if (result && result.error) throw new Error(result.error)
  } catch (err) {
    // Fall through to the RPC list: the backend is missing until the gateway loads it.
    fetchTasks.lastError = err
  }
  const list = unwrap(await host.request('session.list', { limit: 80 }))
  const now = Date.now() / 1000
  const tasks = (list?.sessions || [])
    .filter((s) => (s.started_at || 0) > now - days * 86400)
    .map((s) => ({
      id: s.id,
      title: s.title || '',
      updated_at: s.started_at,
      message_count: s.message_count || 0,
      revision: `${s.message_count || 0}:list`,
      state: 'review',
      first_ask: '',
      last_ask: '',
      last_reply: s.preview || '',
      activity: '',
      files: []
    }))
  return { tasks, now, backend: false }
}

async function fetchTask(id) {
  const result = await ctx.rest(`/task?id=${encodeURIComponent(id)}`, { timeoutMs: 15000 })
  if (!result || !result.ok) throw new Error(result?.error || 'This chat could not be read.')
  return result.task
}

const refresh = () => queryClient.invalidateQueries({ queryKey: KEY })

/** The status the user sees: live signals beat the stored transcript, and a done mark beats both. */
function statusOf(task, live) {
  if (task.done) return 'done'
  if (live.busy[task.id] || live.working[task.id]) return 'working'
  if (live.pending[task.id]) return 'needs_input'
  if (task.state === 'working' || task.state === 'stopped') return task.state
  const ai = live.ai[task.id]
  if (ai && ai.rev === task.revision && typeof ai.needs === 'boolean') return ai.needs ? 'needs_input' : 'review'
  return task.state
}

function firstSentence(text) {
  const plain = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#*_`>|]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  const match = plain.match(/^(.{20,220}?[.!?])(\s|$)/)
  return match ? match[1] : plain.slice(0, 200)
}

function lineOf(task, status, ai) {
  if (status === 'working') return task.activity || 'Working on it…'
  if (ai && ai.line) return ai.line
  if (status === 'needs_input') {
    const tail = String(task.last_reply || '').trim().split('\n').filter(Boolean).pop() || ''
    return firstSentence(tail) || firstSentence(task.last_reply)
  }
  return firstSentence(task.last_reply) || (status === 'stopped' ? 'The last turn did not finish.' : '')
}

function titleOf(task, ai) {
  return (ai && ai.title) || task.title || firstSentence(task.first_ask) || 'Untitled chat'
}

function ago(seconds) {
  const s = Math.max(0, Date.now() / 1000 - (seconds || 0))
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

function fileName(path) {
  return String(path).split(/[\\/]/).pop() || String(path)
}

function fileKind(path) {
  const ext = (fileName(path).split('.').pop() || '').toLowerCase()
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) return 'Image'
  if (['mp4', 'webm', 'mov'].includes(ext)) return 'Video'
  if (['mp3', 'wav', 'ogg', 'm4a'].includes(ext)) return 'Audio'
  if (['html', 'htm'].includes(ext)) return 'Page'
  if (['pdf', 'md', 'docx', 'txt'].includes(ext)) return 'Document'
  if (['xlsx', 'csv'].includes(ext)) return 'Spreadsheet'
  if (['pptx'].includes(ext)) return 'Slides'
  return 'File'
}

/* ─── AI summaries ───────────────────────────────────────────────────────── */

const SUMMARY_PROMPT = `You turn one chat between a user and their AI agent into a task card for the user's to-do list.
Reply with JSON only, no code fences, in this shape:
{"title": "...", "needs": true, "line": "...", "summary": "..."}
title: the task in plain words, 3 to 9 words, starting with a verb, like "Plan a content creation control centre". No quotes, no full stop.
needs: true only when the agent's latest reply asks the user a question or waits on a decision or action from them. False when it reports finished work.
line: one sentence of at most 22 words for the user, saying what is ready for them or what the agent needs from them. Speak to the user ("Your ...", "Should I ...").
summary: one or two sentences on what this task is and why it matters.
Write in the language of the chat. Never invent facts that are not in the chat.`

const queue = []
let running = 0

function wantSummaries(tasks) {
  if (!$settings.get().ai) return
  const ai = $ai.get()
  const busy = $busyAi.get()
  tasks
    .filter((t) => t.state !== 'working' && t.last_reply && (!ai[t.id] || ai[t.id].rev !== t.revision) && !busy[t.id])
    .slice(0, SUMMARY_LIMIT)
    .forEach((t) => {
      if (!queue.some((q) => q.id === t.id)) queue.push(t)
    })
  pump()
}

function pump() {
  while (running < SUMMARY_PARALLEL && queue.length) {
    const task = queue.shift()
    running += 1
    $busyAi.set({ ...$busyAi.get(), [task.id]: true })
    summarize(task)
      .catch(() => null)
      .then((result) => {
        if (result) patch('ai', $ai, task.id, { ...result, rev: task.revision })
        else patch('ai', $ai, task.id, { rev: task.revision, failed: true })
      })
      .finally(() => {
        running -= 1
        const busy = { ...$busyAi.get() }
        delete busy[task.id]
        $busyAi.set(busy)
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
    const clean = (value, cap) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, cap)
    return {
      title: clean(card.title, 90).replace(/[.。]$/, ''),
      needs: Boolean(card.needs),
      line: clean(card.line, 220),
      summary: clean(card.summary, 420)
    }
  } catch {
    return null
  }
}

async function summarize(task) {
  const input = [
    `Chat title: ${task.title || '(none)'}`,
    `First request: ${task.first_ask || '(none)'}`,
    task.last_ask && task.last_ask !== task.first_ask ? `Latest request: ${task.last_ask}` : '',
    `Agent's latest reply: ${String(task.last_reply || '').slice(-1600)}`
  ]
    .filter(Boolean)
    .join('\n\n')
  const result = unwrap(
    await host.request('llm.oneshot', { instructions: SUMMARY_PROMPT, input, max_tokens: 400, temperature: 0.2 })
  )
  return parseCard(result?.text)
}

/* ─── Actions ────────────────────────────────────────────────────────────── */

async function reply(task, text) {
  const body = text.trim()
  if (!body) return false
  try {
    const live = unwrap(
      await host.request('session.resume', { session_id: task.id, lazy: true, omit_messages: true, defer_history: true })
    )
    const sid = live?.session_id || task.id
    if (sid !== task.id) $alias.set({ ...$alias.get(), [task.id]: sid })
    unwrap(await host.request('prompt.submit', { session_id: sid, text: body }))
    if (!task.quiet) host.notify({ kind: 'success', message: 'Sent to the task.' })
    setTimeout(refresh, 1500)
    return true
  } catch (err) {
    // Last resort: open the chat and type it there, the way a person would.
    await host.openSession(task.id).catch(() => {})
    await new Promise((done) => setTimeout(done, 900))
    const sent = host.composer?.submit?.(host.state.focusedSessionId.get(), body)
    if (sent) return true
    host.notifyError?.(err, 'Could not send to this task.')
    return false
  }
}

async function addTask(text) {
  const body = text.trim()
  if (!body) return false
  try {
    const created = unwrap(await host.request('session.create', {}))
    unwrap(await host.request('prompt.submit', { session_id: created.session_id, text: body }))
    host.notify({ kind: 'success', message: 'Task started.' })
    setTimeout(refresh, 2500)
    return true
  } catch (err) {
    host.newChat?.()
    await new Promise((done) => setTimeout(done, 900))
    const sent = host.composer?.submit?.(host.state.focusedSessionId.get(), body)
    if (sent) return true
    host.notifyError?.(err, 'Could not start the task.')
    return false
  }
}

async function toggleDone(task) {
  const done = Boolean(task.done)
  try {
    const result = await ctx.rest('/done', { method: 'POST', body: { id: task.id, done: !done, count: task.message_count } })
    if (!result?.ok) throw new Error(result?.error || 'Could not save.')
    host.notify({ kind: 'info', message: done ? 'Moved back to your tasks.' : 'Marked done.' })
  } catch (err) {
    host.notifyError?.(err, 'Could not change this task. Is the DuoTask plugin turned on?')
  }
  refresh()
}

const openChat = (task) => host.openSession(task.id).catch((err) => host.notifyError?.(err, 'Could not open the chat.'))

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
.dt-page{--dt-text:var(--ui-text-primary);--dt-text2:var(--ui-text-secondary);--dt-text3:var(--ui-text-tertiary);
 --dt-line:var(--ui-stroke-secondary);--dt-line3:var(--ui-stroke-tertiary,var(--ui-stroke-secondary));
 --dt-hover:var(--portal-surface-row-hover,color-mix(in oklab,var(--ui-text-primary) 6%,transparent));
 --dt-sel:var(--portal-surface-selected,color-mix(in oklab,var(--ui-text-primary) 10%,transparent));
 --dt-card:var(--portal-surface-card,var(--ui-bg-card,color-mix(in oklab,var(--ui-text-primary) 4%,transparent)));
 --dt-field:var(--portal-surface-field,color-mix(in oklab,var(--ui-text-primary) 4%,transparent));
 --dt-accent:var(--portal-surface-brand,var(--ui-accent));
 --dt-needs:var(--portal-status-attention,var(--ui-yellow,#d9a400));
 --dt-ready:var(--portal-status-online,var(--ui-green,#3fb950));
 --dt-stop:var(--ui-text-tertiary);
 height:100%;display:grid;grid-template-columns:minmax(340px,44%) 1fr;color:var(--dt-text);
 font-family:var(--portal-font-body,inherit);font-size:13px;min-height:0;overflow:hidden}
.dt-page.dt-narrow{grid-template-columns:1fr}
.dt-col{display:flex;flex-direction:column;min-height:0;min-width:0}
.dt-list{border-right:1px solid var(--dt-line)}
.dt-head{display:flex;align-items:center;gap:8px;padding:14px 16px 6px}
.dt-h1{font-size:15px;font-weight:600;flex:1;font-family:var(--portal-font-display,inherit)}
.dt-icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:7px;
 color:var(--dt-text2);background:none;border:0;cursor:pointer}
.dt-icon:hover{background:var(--dt-hover);color:var(--dt-text)}
.dt-icon[disabled]{opacity:.4;cursor:default}
.dt-icon.dt-on{color:var(--dt-accent)}
.dt-tabs{display:flex;gap:4px;padding:2px 12px 8px}
.dt-tab{border:0;background:none;color:var(--dt-text2);padding:4px 10px;border-radius:7px;cursor:pointer;font:inherit}
.dt-tab:hover{background:var(--dt-hover);color:var(--dt-text)}
.dt-tab.dt-on{background:var(--dt-sel);color:var(--dt-text);font-weight:500}
.dt-tab .dt-n{margin-left:5px;color:var(--dt-text3);font-size:11px}
.dt-field{display:flex;align-items:center;gap:8px;margin:4px 12px 8px;padding:0 10px;border:1px solid var(--dt-line);
 border-radius:10px;background:var(--dt-field)}
.dt-field:focus-within{border-color:var(--dt-accent)}
.dt-field input,.dt-field textarea{flex:1;border:0;outline:0;background:none;color:var(--dt-text);font:inherit;padding:9px 0;resize:none}
.dt-field input::placeholder,.dt-field textarea::placeholder{color:var(--dt-text3)}
.dt-settings{margin:0 12px 8px;padding:10px 12px;border:1px solid var(--dt-line);border-radius:10px;display:grid;gap:8px}
.dt-setrow{display:flex;align-items:center;gap:10px;color:var(--dt-text2)}
.dt-setrow span{flex:1}
.dt-days{display:flex;gap:4px}
.dt-scroll{flex:1;overflow:auto;min-height:0;padding:0 8px 16px}
.dt-sec{display:flex;align-items:center;gap:6px;padding:12px 8px 6px;color:var(--dt-text2);font-weight:500;
 cursor:pointer;user-select:none;background:none;border:0;font:inherit;width:100%;text-align:left}
.dt-sec .dt-n{color:var(--dt-text3);font-weight:400}
.dt-row{display:grid;grid-template-columns:22px 1fr auto;gap:2px 8px;padding:9px 10px;border-radius:9px;cursor:pointer;
 position:relative;border:0;background:none;width:100%;text-align:left;font:inherit;color:inherit}
.dt-row:hover{background:var(--dt-hover)}
.dt-row.dt-on{background:var(--dt-sel)}
.dt-row .dt-title{font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dt-row .dt-age{color:var(--dt-text3);font-size:12px;padding-left:6px}
.dt-row .dt-sub{grid-column:2/4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--dt-text3)}
.dt-row .dt-unseen{position:absolute;right:6px;top:30px;width:6px;height:6px;border-radius:50%;background:var(--dt-accent)}
.dt-st{font-weight:500}
.dt-st-working{color:var(--dt-accent)}.dt-st-needs_input{color:var(--dt-needs)}.dt-st-review{color:var(--dt-ready)}
.dt-st-stopped{color:var(--dt-stop)}.dt-st-done{color:var(--dt-text3)}
.dt-ring{width:15px;height:15px;border-radius:50%;border:2px solid currentColor;margin-top:2px;box-sizing:border-box}
.dt-ring.dt-st-working{border-style:dashed;animation:dt-spin 2.4s linear infinite}
.dt-ring.dt-st-needs_input{border-right-color:transparent;border-bottom-color:transparent;transform:rotate(-45deg)}
.dt-ring.dt-st-stopped{border-style:dotted}
.dt-ring.dt-st-done{background:currentColor}
@keyframes dt-spin{to{transform:rotate(360deg)}}
.dt-files{grid-column:2/4;display:flex;gap:8px;flex-wrap:wrap;margin-top:6px}
.dt-file{display:flex;flex-direction:column;gap:3px;min-width:120px;max-width:170px;padding:10px 12px;border-radius:9px;
 border:1px solid var(--dt-line);background:var(--dt-card);cursor:pointer;text-align:left;color:var(--dt-text);font:inherit}
.dt-file:hover{border-color:var(--dt-accent)}
.dt-file b{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dt-file span{color:var(--dt-text3);font-size:12px}
.dt-bar{display:flex;align-items:center;justify-content:flex-end;gap:4px;padding:10px 14px;border-bottom:1px solid var(--dt-line);min-height:49px;box-sizing:border-box}
.dt-bar .dt-count{color:var(--dt-text3);font-size:12px;margin:0 6px}
.dt-bar .dt-back{margin-right:auto}
.dt-detail{flex:1;overflow:auto;min-height:0}
.dt-inner{max-width:760px;margin:0 auto;padding:28px 28px 24px}
.dt-dh{font-size:21px;font-weight:600;line-height:1.3;margin:0 0 8px;font-family:var(--portal-font-display,inherit)}
.dt-sum{color:var(--dt-text2);line-height:1.55;margin:0 0 8px}
.dt-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;color:var(--dt-text3);margin-bottom:18px}
.dt-link{background:none;border:0;padding:0;color:var(--dt-accent);cursor:pointer;font:inherit;display:inline-flex;align-items:center;gap:4px}
.dt-link:hover{text-decoration:underline}
.dt-steps{margin-top:18px;border-left:1px solid var(--dt-line);margin-left:7px;padding-left:18px}
.dt-earlier{display:flex;align-items:center;gap:6px;color:var(--dt-text3);background:none;border:0;padding:4px 0;cursor:pointer;font:inherit;margin-left:-25px}
.dt-earlier:hover{color:var(--dt-text)}
.dt-step{position:relative;padding:6px 0}
.dt-step:before{content:'';position:absolute;left:-23px;top:12px;width:9px;height:9px;border-radius:50%;background:var(--dt-line)}
.dt-step.dt-last:before{background:var(--dt-accent)}
.dt-ask{color:var(--dt-text2);line-height:1.5;white-space:pre-wrap}
.dt-ask.dt-clip{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;white-space:normal}
.dt-who{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--dt-text3);margin-bottom:2px}
.dt-bubble{margin-top:6px;padding:12px 16px;border-radius:14px;background:var(--dt-card);border:1px solid var(--dt-line3);line-height:1.55;overflow-wrap:anywhere}
.dt-bubble pre{white-space:pre-wrap}
.dt-working{display:flex;align-items:center;gap:8px;color:var(--dt-accent);padding:10px 0}
.dt-compose{padding:10px 18px 16px;border-top:1px solid var(--dt-line)}
.dt-compose .dt-field{max-width:760px;margin:0 auto;align-items:flex-end;padding:2px 6px 2px 12px}
.dt-compose textarea{max-height:160px;min-height:20px}
.dt-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;height:100%;color:var(--dt-text3);text-align:center;padding:24px}
.dt-empty b{color:var(--dt-text2);font-weight:500}
.dt-every{margin-top:6px;border:1px solid var(--dt-line3)}
.dt-spark{color:var(--dt-accent);display:flex;align-items:flex-start;padding-top:1px}
.dt-spark.dt-big{font-size:26px}
.dt-bar-title{margin-right:auto;font-weight:600;padding-left:4px}
.dt-thread{display:flex;flex-direction:column;gap:12px}
.dt-me{align-self:flex-end;max-width:80%;padding:10px 14px;border-radius:14px 14px 4px 14px;
 background:var(--dt-user-bubble,var(--dt-sel));border:1px solid var(--dt-user-bubble-border,transparent);white-space:pre-wrap;line-height:1.5;overflow-wrap:anywhere}
.dt-them{align-self:stretch}
.dt-chips{display:flex;gap:6px;flex-wrap:wrap;max-width:760px;margin:0 auto 8px}
.dt-chip{border:1px solid var(--dt-line);background:none;color:var(--dt-text2);border-radius:999px;padding:4px 11px;cursor:pointer;font:inherit;font-size:12px}
.dt-chip:hover{color:var(--dt-text);border-color:var(--dt-accent)}
.dt-start{margin-top:6px;border:0;border-radius:9px;padding:8px 16px;background:var(--dt-accent);color:var(--dt-midground-foreground,var(--ui-bg-editor));cursor:pointer;font:inherit;font-weight:500}
.dt-start[disabled]{opacity:.6}
.dt-note{margin:0 12px 8px;padding:8px 10px;border-radius:9px;border:1px dashed var(--dt-line);color:var(--dt-text3);font-size:12px;line-height:1.45}
.dt-note code{font-family:var(--portal-font-mono,monospace)}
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

/* ─── Components ─────────────────────────────────────────────────────────── */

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

function Ring({ status }) {
  return jsx('div', { className: `dt-ring dt-st-${status}`, 'aria-label': LABEL[status] })
}

function Files({ paths }) {
  if (!paths || !paths.length) return null
  return jsx('div', {
    className: 'dt-files',
    children: paths.slice(0, 3).map((path) =>
      jsxs(
        'button',
        {
          type: 'button',
          className: 'dt-file',
          title: path,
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

function Row({ row, selected, onPick }) {
  const seen = useValue($seen)
  const unseen = (row.status === 'review' || row.status === 'needs_input') && seen[row.task.id] !== row.task.revision
  return jsxs('button', {
    type: 'button',
    className: 'dt-row' + (selected ? ' dt-on' : ''),
    onClick: () => onPick(row.task.id),
    children: [
      jsx(Ring, { status: row.status }),
      jsx('div', { className: 'dt-title', children: row.title }),
      jsx('div', { className: 'dt-age', children: ago(row.task.updated_at) }),
      jsxs('div', {
        className: 'dt-sub',
        children: [
          jsx('span', { className: `dt-st dt-st-${row.status}`, children: LABEL[row.status] }),
          row.line ? ` · ${row.line}` : ''
        ]
      }),
      jsx(Files, { paths: row.task.files }),
      unseen ? jsx('span', { className: 'dt-unseen' }) : null
    ]
  })
}

function Section({ name, label, rows, selected, onPick }) {
  const [open, setOpen] = useState(name !== 'stopped')
  if (!rows.length) return null
  return jsxs(Fragment, {
    children: [
      jsxs('button', {
        type: 'button',
        className: 'dt-sec',
        onClick: () => setOpen(!open),
        children: [
          label,
          jsx('span', { className: 'dt-n', children: `· ${rows.length}` }),
          icon(open ? 'chevron-down' : 'chevron-right')
        ]
      }),
      open ? rows.map((row) => jsx(Row, { row, selected: selected === row.task.id, onPick }, row.task.id)) : null
    ]
  })
}

function Settings() {
  const settings = useValue($settings)
  const set = (change) => save('settings', $settings, { ...settings, ...change })
  const toggle = (key, label) =>
    jsxs('label', {
      className: 'dt-setrow',
      children: [
        jsx('span', { children: label }),
        Switch
          ? jsx(Switch, { checked: settings[key], onCheckedChange: (value) => set({ [key]: value }) })
          : jsx('input', { type: 'checkbox', checked: settings[key], onChange: (e) => set({ [key]: e.target.checked }) })
      ]
    })
  return jsxs('div', {
    className: 'dt-settings',
    children: [
      toggle('ai', 'AI titles and summaries (one short model call per changed chat)'),
      toggle('notify', 'Tell me when a task needs me or is ready (while I am away)'),
      jsxs('div', {
        className: 'dt-setrow',
        children: [
          jsx('span', { children: 'Show chats from the last' }),
          jsx('div', {
            className: 'dt-days',
            children: [1, 7, 30].map((days) =>
              jsx(
                'button',
                {
                  type: 'button',
                  className: 'dt-tab' + (settings.days === days ? ' dt-on' : ''),
                  onClick: () => set({ days }),
                  children: days === 1 ? 'day' : `${days} days`
                },
                days
              )
            )
          })
        ]
      }),
      jsx('button', {
        type: 'button',
        className: 'dt-link',
        onClick: () => {
          save('ai', $ai, {})
          refresh()
        },
        children: 'Rewrite all summaries'
      })
    ]
  })
}

function AddTask() {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const submit = async () => {
    if (!text.trim() || sending) return
    setSending(true)
    const ok = await addTask(text)
    setSending(false)
    if (ok) setText('')
  }
  return jsxs('div', {
    className: 'dt-field',
    children: [
      icon('add'),
      jsx('input', {
        value: text,
        placeholder: 'Add a task and Hermes starts on it',
        onChange: (e) => setText(e.target.value),
        onKeyDown: (e) => {
          if (e.key === 'Enter') submit()
        }
      }),
      sending && GlyphSpinner ? jsx(GlyphSpinner, {}) : jsx(IconButton, { name: 'newline', tip: 'Start task', onClick: submit, disabled: !text.trim() })
    ]
  })
}

function ListColumn({ rows, all, counts, selected, onPick, backend, loading, error, everything }) {
  const tab = useValue($tab)
  const query = useValue($query)
  const [searching, setSearching] = useState(false)
  const [settings, setSettings] = useState(false)
  const busyAi = useValue($busyAi)
  const writing = Object.keys(busyAi).length

  const sections =
    tab === 'done'
      ? [['done', 'Done', rows]]
      : SECTIONS.map(([name, label]) => [name, label, rows.filter((r) => r.status === name)])

  return jsxs('div', {
    className: 'dt-col dt-list',
    children: [
      jsxs('div', {
        className: 'dt-head',
        children: [
          jsx('div', { className: 'dt-h1', children: 'Tasks' }),
          writing ? jsx(Tip, { content: `Writing ${writing} summar${writing === 1 ? 'y' : 'ies'}…`, children: jsx('span', { className: 'dt-icon', children: jsx(GlyphSpinner, {}) }) }) : null,
          jsx(IconButton, { name: 'search', tip: 'Search tasks', on: searching, onClick: () => { setSearching(!searching); if (searching) $query.set('') } }),
          jsx(IconButton, { name: 'refresh', tip: 'Refresh', onClick: refresh }),
          jsx(IconButton, { name: 'settings-gear', tip: 'DuoTask settings', on: settings, onClick: () => setSettings(!settings) })
        ]
      }),
      jsx('div', {
        className: 'dt-tabs',
        children: TABS.map(([name, label]) =>
          jsxs(
            'button',
            {
              type: 'button',
              className: 'dt-tab' + (tab === name ? ' dt-on' : ''),
              onClick: () => $tab.set(name),
              children: [label, counts[name] ? jsx('span', { className: 'dt-n', children: counts[name] }) : null]
            },
            name
          )
        )
      }),
      settings ? jsx(Settings, {}) : null,
      searching
        ? jsxs('div', {
            className: 'dt-field',
            children: [
              icon('search'),
              jsx('input', { autoFocus: true, value: query, placeholder: 'Search tasks', onChange: (e) => $query.set(e.target.value) })
            ]
          })
        : null,
      jsx(AddTask, {}),
      backend === false
        ? jsxs('div', {
            className: 'dt-note',
            children: [
              'Showing a basic list. For statuses and details, turn on the DuoTask plugin with ',
              jsx('code', { children: 'hermes plugins enable duotask' }),
              ' and restart the gateway.'
            ]
          })
        : null,
      jsxs('div', {
        className: 'dt-scroll',
        children: [
          tab !== 'done' && backend !== false ? jsx(EverythingRow, { selected: selected === EVERYTHING, id: everything, onPick }) : null,
          loading && !all.length
            ? jsx('div', { className: 'dt-empty', children: GlyphSpinner ? jsx(GlyphSpinner, {}) : 'Loading…' })
            : error && !all.length
              ? jsxs('div', { className: 'dt-empty', children: [jsx('b', { children: 'Could not read your chats' }), String(error.message || error)] })
              : !rows.length
                ? jsxs('div', {
                    className: 'dt-empty',
                    children: [
                      jsx('b', { children: tab === 'done' ? 'Nothing marked done yet' : query ? 'No tasks match' : 'No tasks here' }),
                      tab === 'done' ? 'Tick a task when you are happy with it.' : 'Add a task above, or start a chat.'
                    ]
                  })
                : sections.map(([name, label, list]) => jsx(Section, { name, label, rows: list, selected, onPick }, name))
        ]
      })
    ]
  })
}

function Step({ step, last, clip }) {
  if (step.role === 'user') {
    return jsx('div', {
      className: 'dt-step' + (last ? ' dt-last' : ''),
      children: jsxs('div', {
        children: [
          jsx('div', { className: 'dt-who', children: step.steer ? 'You (while it worked)' : 'You' }),
          jsx('div', { className: 'dt-ask' + (clip ? ' dt-clip' : ''), children: step.text })
        ]
      })
    })
  }
  return jsx('div', {
    className: 'dt-step' + (last ? ' dt-last' : ''),
    children: jsxs('div', {
      children: [
        jsx('div', { className: 'dt-who', children: 'Hermes' }),
        clip
          ? jsx('div', { className: 'dt-ask dt-clip', children: firstSentence(step.text) })
          : jsx('div', {
              className: 'dt-bubble',
              children: MessageTextContent ? jsx(MessageTextContent, { text: step.text }) : jsx('pre', { children: step.text })
            })
      ]
    })
  })
}

function Reply({ task }) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const box = useRef(null)
  useEffect(() => setText(''), [task.id])
  useEffect(() => {
    const el = box.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 160) + 'px'
  }, [text])
  const submit = async () => {
    if (!text.trim() || sending) return
    setSending(true)
    const ok = await reply(task, text)
    setSending(false)
    if (ok) setText('')
  }
  return jsx('div', {
    className: 'dt-compose',
    children: jsxs('div', {
      className: 'dt-field',
      children: [
        jsx('textarea', {
          ref: box,
          rows: 1,
          value: text,
          placeholder: 'Reply to task',
          onChange: (e) => setText(e.target.value),
          onKeyDown: (e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) {
              e.preventDefault()
              submit()
            }
          }
        }),
        sending && GlyphSpinner
          ? jsx('span', { className: 'dt-icon', children: jsx(GlyphSpinner, {}) })
          : jsx(IconButton, { name: 'send', tip: 'Send (Enter)', onClick: submit, disabled: !text.trim() })
      ]
    })
  })
}

function Detail({ row, index, total, onStep, onBack, narrow }) {
  const ai = useValue($ai)[row.task.id]
  const [expanded, setExpanded] = useState(false)
  useEffect(() => setExpanded(false), [row.task.id])
  const query = useQuery({
    queryKey: [...KEY, 'task', row.task.id, row.task.revision],
    queryFn: () => fetchTask(row.task.id),
    refetchInterval: row.status === 'working' ? 5000 : false,
    retry: 0
  })
  const steps = query.data?.steps || []
  const lastUser = steps.map((s) => s.role).lastIndexOf('user')
  const recent = lastUser >= 0 ? steps.slice(lastUser) : steps.slice(-1)
  const earlier = lastUser >= 0 ? steps.slice(0, lastUser) : steps.slice(0, -1)
  const done = row.status === 'done'

  return jsxs('div', {
    className: 'dt-col',
    children: [
      jsxs('div', {
        className: 'dt-bar',
        children: [
          narrow ? jsx('span', { className: 'dt-back', children: jsx(IconButton, { name: 'arrow-left', tip: 'Back to tasks', onClick: onBack }) }) : null,
          jsx('span', { className: 'dt-count', children: `${index + 1} of ${total}` }),
          jsx(IconButton, { name: 'chevron-left', tip: 'Previous task', disabled: index <= 0, onClick: () => onStep(-1) }),
          jsx(IconButton, { name: 'chevron-right', tip: 'Next task', disabled: index >= total - 1, onClick: () => onStep(1) }),
          jsx(IconButton, { name: 'comment-discussion', tip: 'Open chat', onClick: () => openChat(row.task) }),
          jsx(IconButton, { name: done ? 'issue-reopened' : 'check', tip: done ? 'Move back to tasks' : 'Mark done', on: done, onClick: () => toggleDone(row.task) })
        ]
      }),
      jsx('div', {
        className: 'dt-detail',
        children: jsxs('div', {
          className: 'dt-inner',
          children: [
            jsx('h1', { className: 'dt-dh', children: row.title }),
            ai?.summary ? jsx('p', { className: 'dt-sum', children: ai.summary }) : null,
            jsxs('div', {
              className: 'dt-meta',
              children: [
                jsx('span', { className: `dt-st dt-st-${row.status}`, children: LABEL[row.status] }),
                '·',
                jsx('span', { children: `Updated ${ago(row.task.updated_at) === 'now' ? 'just now' : ago(row.task.updated_at) + ' ago'}` }),
                '·',
                jsxs('button', { type: 'button', className: 'dt-link', onClick: () => openChat(row.task), children: [icon('comment'), 'Open chat'] }),
                row.task.cwd ? jsxs(Fragment, { children: ['·', jsx('span', { title: row.task.cwd, children: fileName(row.task.cwd) })] }) : null
              ]
            }),
            jsx(Files, { paths: row.task.files }),
            query.isLoading
              ? jsx('div', { className: 'dt-working', children: GlyphSpinner ? jsx(GlyphSpinner, {}) : 'Loading…' })
              : query.error
                ? jsx('div', {
                    className: 'dt-steps',
                    children: jsx(Step, { step: { role: 'assistant', text: row.task.last_reply || 'No reply yet.' }, last: true })
                  })
                : jsxs('div', {
                    className: 'dt-steps',
                    children: [
                      earlier.length
                        ? jsxs('button', {
                            type: 'button',
                            className: 'dt-earlier',
                            onClick: () => setExpanded(!expanded),
                            children: [icon(expanded ? 'chevron-down' : 'chevron-right'), `${earlier.length} earlier step${earlier.length === 1 ? '' : 's'}`]
                          })
                        : null,
                      expanded ? earlier.map((step, i) => jsx(Step, { step, clip: true }, 'e' + i)) : null,
                      recent.map((step, i) => jsx(Step, { step, last: i === recent.length - 1 && row.status !== 'working' }, 'r' + i)),
                      row.status === 'working'
                        ? jsxs('div', { className: 'dt-working', children: [GlyphSpinner ? jsx(GlyphSpinner, {}) : null, row.line] })
                        : null
                    ]
                  })
          ]
        })
      }),
      jsx(Reply, { task: row.task })
    ]
  })
}

/* ─── Everything: DuoTask's own chat ─────────────────────────────────────── */

const KICKOFF = `You are DuoTask, my task partner inside Hermes. This chat is our "Everything" thread: I come here to ask what is going on across all my other Hermes chats.
Use the duotask tools (duotask_list, duotask_read, duotask_mark_done) and follow the duotask skill. Keep answers short and plain and lead with what needs me. Only mark a task done when I ask or say yes.

Start now with a short brief: what needs me, what is ready for me to review, and what still looks like it is working.`

const CHIPS = ["What's ongoing?", 'What needs me?', 'Summarise today', 'What got done this week?']

let creating = null

async function ensureEverything(id) {
  if (id) return id
  if (creating) return creating
  creating = (async () => {
    const created = unwrap(await host.request('session.create', { title: 'DuoTask' }))
    const sid = created.session_id
    await ctx.rest('/everything', { method: 'POST', body: { id: sid } }).catch(() => null)
    unwrap(await host.request('prompt.submit', { session_id: sid, text: KICKOFF, display_kind: 'hidden' }))
    queryClient.setQueriesData({ queryKey: [...KEY, 'tasks'] }, (old) => (old ? { ...old, everything: sid } : old))
    return sid
  })()
  try {
    return await creating
  } finally {
    creating = null
    setTimeout(refresh, 1200)
  }
}

async function talk(id, text) {
  try {
    if (!id) {
      const sid = await ensureEverything(null)
      if (text.trim()) unwrap(await host.request('prompt.submit', { session_id: sid, text: text.trim() }))
      return true
    }
    return await reply({ id, quiet: true }, text)
  } catch (err) {
    host.notifyError?.(err, 'Could not reach DuoTask.')
    return false
  }
}

function EverythingRow({ selected, id, onPick }) {
  const working = useValue($working)
  const busy = Boolean(id && working[runtime(id)])
  return jsxs('button', {
    type: 'button',
    className: 'dt-row dt-every' + (selected ? ' dt-on' : ''),
    onClick: () => onPick(EVERYTHING),
    children: [
      jsx('div', { className: 'dt-spark', children: icon('sparkle') }),
      jsx('div', { className: 'dt-title', children: 'Everything' }),
      jsx('div', { className: 'dt-age', children: busy ? jsx(GlyphSpinner, {}) : null }),
      jsx('div', {
        className: 'dt-sub',
        children: busy ? 'DuoTask is answering…' : id ? 'Ask DuoTask about all your chats' : 'Start a chat that can see all your tasks'
      })
    ]
  })
}

function Bubble({ step }) {
  if (step.role === 'user') return jsx('div', { className: 'dt-me', children: jsx('div', { children: step.text }) })
  return jsx('div', {
    className: 'dt-bubble dt-them',
    children: MessageTextContent ? jsx(MessageTextContent, { text: step.text }) : jsx('pre', { children: step.text })
  })
}

function EverythingView({ id, onBack, narrow }) {
  const working = useValue($working)
  const stream = useValue($stream)
  const sid = id ? runtime(id) : null
  const busy = Boolean(sid && working[sid])
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const end = useRef(null)
  const query = useQuery({
    queryKey: [...KEY, 'everything', id],
    queryFn: () => fetchTask(id),
    enabled: Boolean(id),
    refetchInterval: busy ? 3000 : 20000,
    retry: 0
  })
  const steps = query.data?.steps || []
  const live = sid ? stream[sid] : ''
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'end' })
  }, [steps.length, live, busy])

  const send = async (words) => {
    const body = (words ?? text).trim()
    if (sending || (!body && id)) return
    setSending(true)
    const ok = await talk(id, body)
    setSending(false)
    if (ok && words === undefined) setText('')
    setTimeout(() => queryClient.invalidateQueries({ queryKey: [...KEY, 'everything'] }), 800)
  }

  const intro = jsxs('div', {
    className: 'dt-empty',
    children: [
      jsx('div', { className: 'dt-spark dt-big', children: icon('sparkle') }),
      jsx('b', { children: 'Your DuoTask chat' }),
      'Ask what is ongoing, what needs you, or for a summary of today. It reads all your recent chats and can tick tasks off when you say so.',
      jsx('button', { type: 'button', className: 'dt-start', disabled: sending, onClick: () => send(''), children: sending ? 'Starting…' : 'Start with a brief' })
    ]
  })

  return jsxs('div', {
    className: 'dt-col',
    children: [
      jsxs('div', {
        className: 'dt-bar',
        children: [
          narrow ? jsx(IconButton, { name: 'arrow-left', tip: 'Back to tasks', onClick: onBack }) : null,
          jsx('span', { className: 'dt-bar-title', children: 'Everything' }),
          id ? jsx(IconButton, { name: 'comment-discussion', tip: 'Open as a normal chat', onClick: () => openChat({ id }) }) : null
        ]
      }),
      jsx('div', {
        className: 'dt-detail',
        children: !id
          ? intro
          : jsxs('div', {
              className: 'dt-inner dt-thread',
              children: [
                ...steps.map((step, i) => jsx(Bubble, { step }, i)),
                busy
                  ? jsxs('div', {
                      className: 'dt-bubble dt-them',
                      children: [
                        live ? (MessageTextContent ? jsx(MessageTextContent, { text: live }) : jsx('pre', { children: live })) : null,
                        jsxs('div', { className: 'dt-working', children: [jsx(GlyphSpinner, {}), live ? '' : 'Looking through your chats…'] })
                      ]
                    })
                  : null,
                jsx('div', { ref: end })
              ]
            })
      }),
      id
        ? jsxs('div', {
            className: 'dt-compose',
            children: [
              busy
                ? null
                : jsx('div', {
                    className: 'dt-chips',
                    children: CHIPS.map((chip) => jsx('button', { type: 'button', className: 'dt-chip', onClick: () => send(chip), children: chip }, chip))
                  }),
              jsxs('div', {
                className: 'dt-field',
                children: [
                  jsx('textarea', {
                    rows: 1,
                    value: text,
                    placeholder: 'Message DuoTask',
                    onChange: (e) => setText(e.target.value),
                    onKeyDown: (e) => {
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) {
                        e.preventDefault()
                        send()
                      }
                    }
                  }),
                  sending
                    ? jsx('span', { className: 'dt-icon', children: jsx(GlyphSpinner, {}) })
                    : jsx(IconButton, { name: 'send', tip: 'Send (Enter)', onClick: () => send(), disabled: !text.trim() })
                ]
              })
            ]
          })
        : null
    ]
  })
}

function Page() {
  useStyle()
  const settings = useValue($settings)
  const working = useValue($working)
  const ai = useValue($ai)
  const pending = useValue($pending)
  const busy = useValue(host.state.busyBySession) || {}
  const tab = useValue($tab)
  const query = useValue($query)
  const selected = useValue($selected)
  const viewport = useValue(host.state.viewport)
  const narrow = Boolean(viewport?.narrow) || (viewport?.width || 1200) < 900

  const tasks = useQuery({
    queryKey: [...KEY, 'tasks', settings.days],
    queryFn: () => fetchTasks(settings.days),
    refetchInterval: 12000,
    retry: 1
  })
  const list = tasks.data?.tasks || []

  const all = useMemo(() => {
    const live = { ai, pending, busy, working }
    return list.map((task) => {
      const status = statusOf(task, live)
      const card = ai[task.id]?.rev === task.revision ? ai[task.id] : ai[task.id]?.title ? { title: ai[task.id].title } : null
      return { task, status, title: titleOf(task, card), line: lineOf(task, status, card) }
    })
  }, [list, ai, pending, busy, working])

  useEffect(() => {
    if (!all.length) return
    announce(all)
    wantSummaries(all.filter((r) => r.status !== 'done' && r.status !== 'working').map((r) => r.task))
  }, [all, settings.ai])

  const counts = {
    all: all.filter((r) => r.status !== 'done').length,
    needs: all.filter((r) => r.status === 'needs_input').length,
    working: all.filter((r) => r.status === 'working').length,
    done: all.filter((r) => r.status === 'done').length
  }

  const words = query.trim().toLowerCase()
  const rows = all
    .filter((r) =>
      tab === 'done' ? r.status === 'done' : tab === 'needs' ? r.status === 'needs_input' : tab === 'working' ? r.status === 'working' : r.status !== 'done'
    )
    .filter((r) => !words || `${r.title} ${r.line} ${r.task.title}`.toLowerCase().includes(words))
  const ordered =
    tab === 'done' ? rows : SECTIONS.flatMap(([name]) => rows.filter((r) => r.status === name))

  const index = ordered.findIndex((r) => r.task.id === selected)
  const current = index >= 0 ? ordered[index] : null
  const showing = selected === EVERYTHING || current

  useEffect(() => {
    if (current) patch('seen', $seen, current.task.id, current.task.revision)
  }, [current?.task.id, current?.task.revision])

  useEffect(() => {
    if (!selected && ordered.length && !narrow) $selected.set(ordered[0].task.id)
  }, [ordered.length, narrow])

  const step = (delta) => {
    const next = ordered[index + delta]
    if (next) $selected.set(next.task.id)
  }

  useEffect(() => {
    const onKey = (e) => {
      const target = e.target
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      if (e.key === 'j' || e.key === 'ArrowDown') step(1)
      else if (e.key === 'k' || e.key === 'ArrowUp') step(-1)
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const listColumn = jsx(ListColumn, {
    rows,
    all,
    counts,
    selected,
    onPick: (id) => $selected.set(id),
    backend: tasks.data?.backend,
    loading: tasks.isLoading,
    error: tasks.error,
    everything: tasks.data?.everything || null
  })
  const detail = selected === EVERYTHING
    ? jsx(EverythingView, { id: tasks.data?.everything || null, onBack: () => $selected.set(null), narrow })
    : current
    ? jsx(Detail, { row: current, index, total: ordered.length, onStep: step, onBack: () => $selected.set(null), narrow })
    : jsxs('div', {
        className: 'dt-empty',
        children: [icon('checklist', { style: { fontSize: 28 } }), jsx('b', { children: 'Pick a task' }), 'Its summary, steps and latest reply show here.']
      })

  return jsx('div', {
    className: 'dt-page h-full' + (narrow ? ' dt-narrow' : ''),
    children: narrow ? (showing ? detail : listColumn) : [jsx(Fragment, { children: listColumn }, 'l'), jsx(Fragment, { children: detail }, 'd')]
  })
}

/* ─── Registration ───────────────────────────────────────────────────────── */

export const internals = { statusOf, lineOf, titleOf, parseCard, firstSentence, fileKind, ago }

export default {
  id: ID,
  name: 'DuoTask',
  register(context) {
    ctx = context
    load()

    const mark = (kind) => (event) => {
      if (!event?.session_id) return
      $pending.set({ ...$pending.get(), [event.session_id]: kind })
      refresh()
    }
    const clear = (event) => {
      if (!event?.session_id || !$pending.get()[event.session_id]) return
      const next = { ...$pending.get() }
      delete next[event.session_id]
      $pending.set(next)
    }
    ctx.onEvent('approval.request', mark('approval'))
    ctx.onEvent('clarify.request', mark('clarify'))
    ;['approval.settled', 'clarify.settled', 'approval.cancelled', 'message.start'].forEach((type) => ctx.onEvent(type, clear))
    const setIn = (store, id, value) => {
      const next = { ...store.get() }
      if (value === undefined) delete next[id]
      else next[id] = value
      store.set(next)
    }
    ctx.onEvent('message.start', (event) => {
      if (!event?.session_id) return
      setIn($working, event.session_id, true)
      setIn($stream, event.session_id, '')
    })
    ctx.onEvent('message.delta', (event) => {
      const text = event?.payload?.text
      if (!event?.session_id || typeof text !== 'string' || !$working.get()[event.session_id]) return
      setIn($stream, event.session_id, ($stream.get()[event.session_id] || '') + text)
    })
    ctx.onEvent('message.complete', (event) => {
      if (event?.session_id) {
        setIn($working, event.session_id, undefined)
        setIn($stream, event.session_id, undefined)
      }
      setTimeout(refresh, 600)
    })
    ctx.onEvent('plugin.duotask.changed', () => refresh())

    ctx.registerMany([
      { id: 'page', area: ROUTES_AREA, data: { path: ROUTE }, render: () => jsx(Page, {}) },
      { id: 'nav', area: SIDEBAR_NAV_AREA, data: { path: ROUTE, label: 'DuoTask', codicon: 'checklist' } },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: {
          id: 'duotask.open',
          label: 'DuoTask: Open tasks',
          keywords: ['tasks', 'duet', 'todo', 'inbox'],
          run: () => host.navigate(ROUTE)
        }
      }
    ])
  }
}
