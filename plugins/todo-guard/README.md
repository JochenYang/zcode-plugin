# todo-guard

Stop hook that keeps the session todo list honest.

ZCode does not inject the todo list into the model's context and its built-in reminder only fires after 10 turns without a `TodoWrite` call (and only says "maybe use TodoWrite"), so turns routinely end with items still marked `in_progress`. This plugin closes the gap at the one moment it can be enforced: when the model stops.

On every `Stop` event the hook opens the ZCode session database **read-only** (`~/.zcode/cli/db/db.sqlite`, override with `ZCODE_SESSION_DB_PATH`) and checks `todo` for the current `sessionId`:

- any `pending` / `in_progress` items → returns `{"decision":"block","reason":...}` listing them, so the host lets the model take one more round to finish, mark them `completed`, or drop them
- nothing unfinished → stays silent
- anything unusual (missing db, unreadable row, unknown session, non-interactive session, plan mode, bad stdin) → stays silent (fail open)

Scope limits, by design:

- Only top-level `interactive` sessions are guarded. Subagent / workflow / side-chat sessions (`task_type != 'interactive'` or with `parent_id`) are skipped because they usually have no `TodoWrite` tool.
- The block is capped by the host (`MAX_STOP_HOOK_CONTINUATIONS`, currently 3), so even a stubborn model gets through eventually.
- The hook checks state, not truth: it can catch "marked nothing", not "marked everything but did nothing".

Needs Node >= 22.13 on PATH (`node:sqlite`). Zero dependencies, no writes to the session database.

## Test

```sh
node --test plugins/todo-guard/tests/*.test.mjs
```
