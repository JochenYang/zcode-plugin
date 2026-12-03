#!/usr/bin/env node
// Stop hook: refuse to end the turn while the session todo list still has
// unfinished items (pending / in_progress).
//
// Why this exists: the host injects no todo state into the model's context and
// its reminder only fires after 10 turns without a TodoWrite call, so the model
// routinely ends a turn with items still marked in_progress. This hook reads the
// session database read-only and blocks the stop with the unfinished items in
// the reason, which the host turns into one more model round.
//
// Design rules:
// - Fail open. Any error (no node:sqlite, missing db, unreadable row, bad
//   stdin) exits 0 with no output. A guard must never trap a session.
// - Interactive sessions only. Subagents and side chats usually have no
//   TodoWrite tool; blocking them would burn the host's stop-hook budget.
// - Plan mode is left alone; ExitPlanMode is the intended end of that flow.
// - The host caps stop-hook continuations (3), so even a stubborn model gets
//   stopped eventually. The reason always offers a way out that needs no work:
//   mark done / delete the item / state why it cannot proceed.
//
// Node >= 22.13 required for node:sqlite; older nodes take the fail-open path.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MAX_LISTED = 10;
const CONTENT_MAX = 120;

function allow() {
  process.exit(0);
}

function block(reason) {
  process.stdout.write(JSON.stringify({ decision: "block", reason }) + "\n");
  process.exit(0);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function oneLine(text, max) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

async function main() {
  let input;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    return allow();
  }

  const mode = input?.mode ?? input?.permission_mode;
  if (mode === "plan") return allow();

  const sessionId = input?.sessionId ?? input?.session_id;
  if (typeof sessionId !== "string" || sessionId.length === 0) return allow();

  const dbPath =
    process.env.ZCODE_SESSION_DB_PATH ||
    join(homedir(), ".zcode", "cli", "db", "db.sqlite");
  if (!existsSync(dbPath)) return allow();

  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    return allow();
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return allow();
  }

  try {
    const session = db
      .prepare("select task_type, parent_id from session where id = ?")
      .get(sessionId);
    // Unknown session (draft store, another database) or not a top-level
    // interactive session: nothing to guard.
    if (!session) return allow();
    if (session.task_type !== "interactive") return allow();
    if (session.parent_id) return allow();

    const rows = db
      .prepare(
        "select status, content from todo where session_id = ? and status != 'completed' order by position asc",
      )
      .all(sessionId);
    if (rows.length === 0) return allow();

    const listed = rows
      .slice(0, MAX_LISTED)
      .map((row, i) => `${i + 1}. [${row.status}] ${oneLine(row.content, CONTENT_MAX)}`);
    const overflow = rows.length > MAX_LISTED ? `…以及另外 ${rows.length - MAX_LISTED} 项` : null;
    const second = input?.stopHookActive ?? input?.stop_hook_active;
    const reasonLines = [
      `Stop hook：todo 列表里还有 ${rows.length} 项未完成：`,
      ...listed,
    ];
    if (overflow) reasonLines.push(overflow);
    reasonLines.push(
      "",
      "请逐一处理：已经做完的用 TodoWrite 标记为 completed；已经不再需要的从列表中删除；确实无法推进的，说明原因后结束。",
    );
    if (second) reasonLines.push("（这是再次提醒，请不要忽略。）");
    const reason = reasonLines.join("\n");
    return block(reason);
  } catch {
    return allow();
  } finally {
    try {
      db.close();
    } catch {
      // 已经放行或已 block；关闭失败不影响结果。
    }
  }
}

main().catch(() => allow());
