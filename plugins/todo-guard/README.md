# todo-guard

Stop hook that reminds the model once when a turn ends with unfinished todo items.

ZCode does not inject the todo list into the model's context and its built-in reminder only fires after 10 turns without a `TodoWrite` call (and only says "maybe use TodoWrite"), so turns routinely end with items still marked `in_progress`. This plugin closes the gap at the one moment it can be enforced: when the model stops.

On every `Stop` event the hook opens the ZCode session database **read-only** (`~/.zcode/cli/db/db.sqlite`, override with `ZCODE_SESSION_DB_PATH`) and checks `todo` for the current `sessionId`:

- any `pending` / `in_progress` items → returns `{"decision":"block","reason":...}` listing them, so the host lets the model take one more round to finish, mark them `completed`, or drop them
- nothing unfinished → stays silent
- anything unusual (missing db, unreadable row, unknown session, non-interactive session, plan mode, bad stdin, unreadable state) → stays silent (fail open)

It reminds, it does not nag:

- **Once per turn.** The host sends `stopHookActive` on every continuation after the first block, and those are waved through. A turn that ends with deliberately unfinished items (a subagent still running, a commit awaiting the user's approval) would otherwise cost three extra model rounds.
- **Once per unchanged list.** The unfinished items are fingerprinted (SHA-1 of status + content, truncated) and remembered per session in `stop-guard-state.json` under the plugin data directory (`TODO_GUARD_STATE_FILE` overrides the path). If the next stop sees the same fingerprint within 24 hours, the model has already been told and chose to keep them open, so it stops. Any change to the list — an item completed, dropped or added — is a new reminder. The state file holds only hashes and timestamps, never todo text.

Scope limits, by design:

- Only top-level `interactive` sessions are guarded. Subagent / workflow / side-chat sessions (`task_type != 'interactive'` or with `parent_id`) are skipped because they usually have no `TodoWrite` tool.
- The hook checks state, not truth: it can catch "marked nothing", not "marked everything but did nothing".
- It cannot tell a forgotten item from one that is deliberately open; the fingerprint is what keeps the second case from being re-litigated every turn.

Needs Node >= 22.13 on PATH (`node:sqlite`). Zero dependencies, no writes to the session database.

## Test

```sh
node --test plugins/todo-guard/tests/*.test.mjs
```
