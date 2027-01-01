# DuoTask

[![License: MIT](https://img.shields.io/github/license/tuancookiez-hub/hermes-duotask)](LICENSE)
[![Python](https://img.shields.io/github/languages/top/tuancookiez-hub/hermes-duotask)](https://github.com/tuancookiez-hub/hermes-duotask/search?l=python)
[![Hermes plugin](https://img.shields.io/badge/Hermes%20Desktop-plugin-7C3AED)](https://github.com/tuancookiez-hub/hermes-duotask#install)
[![Last commit](https://img.shields.io/github/last-commit/tuancookiez-hub/hermes-duotask/main)](https://github.com/tuancookiez-hub/hermes-duotask/commits/main)

**Do your task, together.** A task companion for Hermes Desktop: every chat becomes a task, a morning brief and **Scan now** tell you what to do next, and one view shows what needs you.

*Duo* because it works with you; *Du* as in do your task.

![DuoTask](docs/banner.png)

DuoTask reads your recent Hermes chats and turns each one into a task with a plain status, a plan card and
a one-line note on where it stands. One feed shows everything that came back, a morning brief tells you
what needs you, and you can reply to any task, open its chat, or tick it off without leaving the page.

| Everything | Tasks | Task panel |
|---|---|---|
| ![Everything feed](docs/screenshots/everything.png) | ![Tasks list](docs/screenshots/tasks.png) | ![Task panel](docs/screenshots/task-panel.png) |

## Statuses

| Ring | Status | Means |
|---|---|---|
| spinning arc | **Working** | the agent is mid-turn (live), or its last step is fresh and not a final reply |
| yellow arc | **Needs input** | it asked you something, or an approval or question is waiting |
| green, nearly closed | **Ready for review** | it finished and is waiting for you to look |
| dotted | **Waiting on someone** | the plan card says it waits on a person or service ("Apple Developer Support") |
| dotted | **Stopped** / **Snoozed** | the last turn did not finish / you snoozed it |
| filled with a tick | **Done** | you marked it done; it reopens by itself if the chat continues |

Only you mark a task done: hover its ring and click the tick, or press **Mark as done**. Every done
has an **Undo**.

## What you get

- **Everything:** your conversation with DuoTask (one long-running chat with DuoTask, never a new one per day).
  Ask what is going on, what needs you, or for a summary, and hand it new work; it names tasks as links.
  Small lines mark the tasks it started and the follow-ups it sent. Other chats' replies stay in their tasks.
- **Morning brief** (off by default; switch it on in Settings) at a time you pick (default 08:00), run as a Hermes routine named **DuoTask brief**
  (it shows under Routines, runs even when Desktop is closed, and each brief lands in your Inbox and in
  Everything): at most six short lines you can take in at a
  glance: an overview, what needs you, and where to start. Optionally (**Check my email in the brief**, off
  by default) it also reads the last day of email through the email tools you have connected to Hermes,
  read-only, and adds up to three emails that need you.
- **Scan now:** a button on Everything and Tasks (and in the command palette) for a fresh look any time:
  DuoTask reads your tasks, numbers them in the order to do them with a short why, suggests anything
  missing, and answers with your top three.
- **Tasks:** Important (by priority, recency or status) and Resolved, with All / Suggested / Scheduled
  tabs and a sort-and-filter menu.
- **Plan cards (AI):** per task, a goal, 2–7 named steps (done / current / next) and who it waits on,
  rewritten only when that chat moves on. Can be turned off.
- **Task panel:** Overview (summary, goal, steps, latest reply with Show more, Mark as done) or Chat
  (the conversation in place), switched with the small card above **Reply to task**. Replies go into
  that task's own chat. **Open chat** jumps to the chat in Hermes.
- **Sessions** in the left column (files live in Hermes's own Library).
- **Set aside (dropped):** when a scan reads a task's chat and sees you've moved on (abandoned, replaced, or you said you wouldn't do it), it moves the task to **Dropped** with a one-line why. Dropped tasks are not ranked and leave the open list; the tick or **Move back to my tasks** reopens one. A scan never marks a task done.
- **One list across your Hermes agents (optional, off by default):** turn on *Other Hermes agents* and chats from every agent (profile) join the same list, tagged with the agent's name. DuoTask reads their `state.db` read-only; replying or opening a task goes to the agent that owns it. To use DuoTask while another agent is selected, install it there too (`hermes -p <agent> plugins install duotask --enable`); all of them share one list, kept in your main Hermes home.
- **Other agents (optional, off by default):** if DuoTask finds Claude Code or Codex sessions on your
  computer, it asks once whether to show them in Tasks, tagged with the agent and project. They are
  read-only: the panel offers a **Copy resume command** button instead of a reply box. Turn each one on
  or off any time under Settings → Sessions from other agents.
- **Suggested:** work DuoTask noticed (new tasks, follow-ups) waiting for your **Do it** or **Dismiss**.

## Agent tools

The DuoTask chat (and any chat) can use these tools; the bundled `duotask` skill tells the model how.

| Tool | Does |
|---|---|
| `duotask_list` | recent chats as tasks with status, goal, next step, waiting on |
| `duotask_read` | one task's conversation by id |
| `duotask_update` | rename, set waiting on / next step / note, snooze |
| `duotask_followup` | propose a message into a task's chat |
| `duotask_start` | start new work as its own task chat, or only suggest it |
| `duotask_rank` | after a scan, set the order to do open tasks in, each with a short why |
| `duotask_mark_done` | tick off or reopen, only when the user asks or confirms |

## Install

```bash
hermes plugins install tuancookiez-hub/hermes-duotask
hermes plugins enable duotask
hermes gateway restart          # loads the tools and the /api/plugins/duotask routes
```

Once listed in the catalog: `hermes plugins install duotask`.

Then in Hermes Desktop: Capabilities → Plugins → turn on DuoTask (⌘K → Reload desktop plugins if it
doesn't appear), and click the checklist icon on the left rail.

## Disclosures

- **Reads outside its own data, read-only:** your chats in `$HERMES_HOME/state.db` (opened in SQLite
  read-only mode), and your Hermes routines in `$HERMES_HOME/cron/jobs.json` for the Scheduled tab.
- **Other agents (only after you say yes):** reads Claude Code sessions in `~/.claude/projects` and
  Codex sessions in `~/.codex/sessions`, read-only. Before you answer, it only checks whether those
  folders exist and counts this week's files. It never changes, continues or runs those agents.
- **Writes** only its own state, `$HERMES_HOME/plugin-data/duotask/state.json` (done marks, plan cards,
  your edits, the day chats, follow-ups; entries older than 120 days are pruned), and its settings in
  Desktop plugin storage.
- **Creates one Hermes routine,** **DuoTask brief**, only after you switch the morning brief on in Settings,
  and keeps its time in step with your setting (turning the brief off removes it). Opening the page never
  schedules anything. Each run is one agent turn on your model. In a brief DuoTask only reports and suggests;
  it never sends messages or changes tasks on its own.
- **Sends chat messages without a click in these cases:**
  - the first message setting up your one DuoTask chat, the first time you talk to it;
  - new tasks the DuoTask chat starts because you asked it to;
  - safe follow-ups into other task chats, only if you turn on **Send safe follow-ups by itself**
    (off by default).
  Any follow-up or new task whose text would send, post, pay, delete, sign, deploy, push or similar
  waits for your **Do it**. The backend enforces this, not only the page.
  Those messages are ordinary chat turns: the agent in that chat still asks for approval as usual.
- **Email (optional, off by default):** with **Check my email in the brief** on, the brief reads the
  last 24 hours of mail through your own Hermes email tools (for example a connected Gmail). Read-only:
  it never sends, replies, archives, labels or deletes.
- **Model calls:** plan cards use `llm.oneshot` on your own model, at most 24 per refresh, two at a time,
  only for chats that changed (turn off in Settings). The brief and the DuoTask chat are normal turns.
- No network requests of its own, no telemetry, no credentials, no self-update, no background processes.

## Limits

- Automatic follow-ups run from the page's timer, so Hermes Desktop has to be open for them. The brief
  is a routine and does not need Desktop open (on a Hermes without routine support, the page's timer
  writes it instead).
- Working without a live signal is a guess from the transcript.
- Reads the current profile's chats only.

## Tests

```bash
uv run --no-project -q --with pytest --with fastapi python -m pytest -q tests/
node --test tests/desktop.test.mjs
node tests/render_check.mjs <a node_modules folder with react and react-dom>
hermes plugins validate . --install-deps
```

MIT licence.

## Support

<a href="https://ko-fi.com/tuandev"><img src="https://raw.githubusercontent.com/tuancookiez-hub/.github/main/assets/kofi.png" width="640" alt="Buy me a coffee: scan the code or click to open ko-fi.com/tuandev"></a>
