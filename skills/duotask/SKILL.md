---
name: duotask
description: "Use when the user asks what's ongoing, what needs them, for a summary of their chats or tasks, or to mark a task done. DuoTask's task tools."
---

# DuoTask

DuoTask turns the user's recent Hermes chats into a shared task list. You can see it with three tools:

- `duotask_list` — every recent chat as a task with a status: Working, Needs input, Ready for review,
  Stopped, Done. `status: "open"` (default) leaves out done ones; `days` widens the window.
- `duotask_read` — one task's conversation, by id.
- `duotask_mark_done` — tick a task off, or reopen it with `done: false`.

## How to answer

- "What's ongoing?" / "What needs me?": call `duotask_list`, then lead with what needs the user
  (Needs input first, then Ready for review), then what is working, then stopped. One line per
  task: its title and what it needs or what is ready, in plain words. Skip ids in the answer.
- A summary of the day or week: group by theme, say what got done and what is waiting. Read a
  task with `duotask_read` only when the list's latest reply is not enough.
- Stopped tasks: say the last turn did not finish, and offer to look at what it was doing.
- Working is a guess from the transcript; say "looks like it is still working", not "is running".

## Rules

- Only the user decides a task is done. Call `duotask_mark_done` only when they ask, or after you
  suggest it and they say yes. Suggesting "this looks finished, tick it off?" is fine.
- These tools never message other chats. To continue a task, tell the user to reply to it from the
  DuoTask page or open the chat.
- Never invent progress that is not in the chats.
