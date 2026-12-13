# DuoTask

A Claude Duet-style **Tasks** page for Hermes Desktop: you and Hermes, working the same to-do list.

Every recent chat becomes a task with a plain status and a one-line note on where it stands:

| Status | Means |
|---|---|
| **Working** | the agent is mid-turn (live), or its last step is fresh and not a final reply |
| **Needs input** | it asked you something, or an approval / question is waiting |
| **Ready for review** | it finished and is waiting for you to look |
| **Stopped** | the last turn did not finish |
| **Done** | you ticked it off (it reopens by itself if the chat continues) |

## What you get

- **Everything:** one feed. Your talk with DuoTask (a fresh DuoTask chat each day), every other chat's
  replies as updates under that task's name, files they made as cards, "Started …" lines and the
  follow-ups DuoTask sent. Grouped by time; "Show earlier" goes back further.
- **Morning brief** at a time you pick (default 08:00, Settings in the left column): Needs you, Ready for
  review, Still going or stuck, Yesterday, Do next. It also fixes out-of-date task cards and proposes
  follow-ups. Runs while Hermes Desktop is open; if it was closed at that time, it runs when you open it.
- **Tasks:** sections Needs you, Working, Ready for review, Waiting on someone, Stopped, Snoozed, plus
  Resolved. Each row shows the status line and the next step.
- **Plan cards (AI):** per task, a goal, 2–7 named steps (done / current / next) and who it waits on,
  rewritten whenever the chat moves on (one `llm.oneshot` call per changed chat; can be turned off).
- **Task panel:** Overview (summary, goal, steps with "What Hermes did", latest reply with Show more,
  Mark as done) or Chat (the conversation in place), Reply to task, `1 of N`, Open in Hermes.
- **Files** and **Sessions** (chats running or waiting right now) in the left column.
- **Follow-ups:** the DuoTask chat can propose messages into other task chats. Safe ones (retry, continue
  a draft) go out by themselves if you allow it; anything that sends, posts, pays, deletes, signs,
  deploys or pushes waits for your **Do it**, checked by the tool and again by keyword.
- **Only you mark tasks done**; a done task reopens by itself if its chat continues.

## Agent tools

| Tool | Does |
|---|---|
| `duotask_list` | recent chats as tasks with status, goal, next step, waiting on |
| `duotask_read` | one task's conversation by id |
| `duotask_update` | rename, set waiting on / next step / note, snooze |
| `duotask_followup` | propose a message into a task's chat (risky ones wait for Do it) |
| `duotask_start` | start new work as its own task chat |
| `duotask_mark_done` | tick off or reopen, only when the user asks or confirms |

## Install (local)

```bash
git clone "E:/Hermes Plugin Hackathons/duotask" "$HERMES_HOME/plugins/duotask"
hermes plugins enable duotask
hermes gateway restart          # loads the tools and the /api/plugins/duotask routes
```

Then Capabilities → Plugins → turn on DuoTask (⌘K → Reload desktop plugins if it doesn't appear).

## Disclosures

- Reads `state.db` read-only. Writes only its own state (`$HERMES_HOME/plugin-data/duotask/state.json`:
  done marks, plan cards, edits, the day chats, follow-ups) and its settings in Desktop plugin storage.
- Sends ordinary chat messages when you press Send, at the brief (two hidden messages a day), for tasks
  the DuoTask chat starts, and for follow-ups as above.
- Plan cards: at most 24 `llm.oneshot` calls per refresh, two at a time, only for chats that changed.
- No network requests of its own, no telemetry, no background processes.

## Limits

- The brief and follow-ups need Hermes Desktop open (they run from the page's timer).
- Working without a live signal is a guess from the transcript.
- Reads the current profile's chats only.

## Tests

```bash
node --test tests/desktop.test.mjs
node tests/render_check.mjs <path to a node_modules with react and react-dom>
uv run --no-project -q --with pytest python -m pytest -q tests/
```

MIT licence.
