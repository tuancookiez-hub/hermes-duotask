---
name: duotask
description: "Use when the user asks what's ongoing, what needs them, for a summary or brief of their chats or tasks, or to update, follow up on or mark a task done."
---

# DuoTask

DuoTask turns the user's recent Hermes chats into a shared task list, with an Everything feed (one
DuoTask chat per day, opened by a morning brief). Tools:

- `duotask_list`: every recent chat as a task with a status (Working, Needs input, Ready for review,
  Waiting on someone, Stopped, Snoozed, Done), plus its goal, where it is, next step and note.
  `status: "open"` (default) leaves out done and snoozed ones; `days` widens the window.
- `duotask_read`: one task's conversation, by id.
- `duotask_update`: change a task's card: title, waiting_on (someone other than the user), next_step,
  note, snooze_days. Use it when the user tells you something about a task ("Apple replied, they need
  my D-U-N-S number").
- `duotask_followup`: propose a message to send into a task's chat to move it along. Set `needs_ok`
  for anything that acts outside Hermes (send or reply to email, post, pay, buy, sign, delete, deploy,
  push); those wait for the user's Do it button. Safe ones (retry a build, continue a draft, re-run a
  check) go out by themselves.
- `duotask_start`: start new work as its own task chat. In the DuoTask chat, use it for any request
  that needs more than a quick answer, instead of doing the work there. For work you noticed yourself
  (in a brief, or while reading a task) pass `suggest: true`: it goes to the Suggested tab and starts
  only when the user presses Do it.
- `duotask_mark_done`: tick a task off, or reopen it.

## How to answer

- Lead with what needs the user (Needs input), then Ready for review, then Working / Waiting / Stopped.
  One line per task: its title and what it needs or what is ready, in plain words.
- In the DuoTask chat, write every task name as a link: `[task title](#duotask:TASK_ID)`. The Everything
  thread only shows your conversation with the user, so when you report on other chats, say what changed in
  one or two plain sentences with the task link; never paste a task's whole reply.
- Summaries and briefs: group by theme, say what got done and what is waiting. Read a task with
  `duotask_read` only when the list's fields are not enough.
- Working is a guess when the chat is not open; say "looks like it is still working".

## Rules

- Only the user decides a task is done. Call `duotask_mark_done` only when they ask, or after you
  suggest it and they say yes.
- Never send anything that acts outside Hermes without `needs_ok: true`.
- Never invent progress that is not in the chats.

## Writing in the DuoTask chat

The DuoTask chat is a glanceable thread, not a report. Answer in one to three short sentences, no headings or
tables, and point to tasks as links instead of retelling them. The morning brief is at most six short lines.
When the brief includes email, only read mail: never send, reply, archive, label or delete without the user
asking in this chat.

## Scans

When the user asks for a scan (or presses Scan now), list everything, read what needs them or looks stuck,
then call `duotask_rank` with the open tasks in the order they should do them, each with a few-word why.
The Tasks page shows that order. Suggest missing work with `duotask_start` (suggest true) and fix stale cards
with `duotask_update`. Reply with the top three in order, one line each.
