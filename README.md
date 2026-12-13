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

- **A rail button and a page** (`/duotask`): tabs for All, Needs you, Working and Done, search, and
  sections ordered by what needs you first. Files the agent produced (`MEDIA:` lines) show as cards.
- **Task detail:** an AI summary, the earlier steps (collapsed), the latest reply rendered like the chat,
  **Reply to task** (sends into that chat without leaving the page), **Open chat**, **Mark done**, and
  `1 of N` arrows (or `j`/`k`).
- **Add a task:** type it at the top and Hermes starts a new chat on it.
- **Everything:** DuoTask's own chat. Ask "what's ongoing?", "what needs me?" or "summarise today".
  It reads all your recent chats through three tools and ticks tasks off when you say so. The
  first message is a short brief.
- **Notifications:** while you are away from Hermes, a task that goes from Working to Needs input or
  Ready for review posts a native notification (can be turned off).

## Agent tools

| Tool | Does |
|---|---|
| `duotask_list` | recent chats as tasks with statuses (`status`: open / all / one status; `days`) |
| `duotask_read` | one task's conversation by id |
| `duotask_mark_done` | tick off or reopen a task; only when the user asks or confirms |

The bundled `duotask` skill tells the model how to answer with them.

## Install (local)

```bash
git clone "file:///E:/Hermes Plugin Hackathons/duotask" "$HERMES_HOME/plugins/duotask"
hermes plugins enable duotask
hermes gateway restart          # loads the tools and the /api/plugins/duotask routes
```

Then in Desktop: Capabilities → Plugins → turn on DuoTask's desktop half (⌘K → Reload desktop plugins if
it doesn't appear).

## Disclosures

- Reads `state.db` **read-only**. The only things it writes are its own done list and the Everything chat
  id (`$HERMES_HOME/plugin-data/duotask/state.json`), plus seen marks, cached summaries and settings in
  Desktop plugin storage.
- AI titles and summaries are optional: one `llm.oneshot` call per changed chat (at most 24 per refresh,
  two at a time) on your default model. Turn them off in the page's settings.
- Replying, adding a task and the Everything chat send ordinary chat messages, only when you press Send.
  Starting the Everything chat sends one hidden instruction message that sets it up.
- No network requests of its own, no telemetry, no background processes.

## Limits

- **Working** without a live signal is a guess from the transcript (fresh, not a final reply). Chats
  running in another window or the CLI show as working only by that guess.
- **Needs input** without AI is a guess: the reply's last lines end with a question.
- Reads the current profile's chats only.

## Tests

```bash
node --test tests/desktop.test.mjs
uv run --no-project -q --with pytest python -m pytest -q tests/
```

MIT licence.
