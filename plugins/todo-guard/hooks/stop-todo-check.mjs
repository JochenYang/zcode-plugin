#!/usr/bin/env node
// Stop hook: remind the model once when a turn ends with unfinished todo items
// (pending / in_progress), then let it stop.
//
// Why this exists: the host injects no todo state into the model's context and
// its reminder only fires after 10 turns without a TodoWrite call, so the model
// routinely ends a turn with items still marked in_progress. This hook reads the
// session database read-only and blocks the stop once with the unfinished items
// in the reason, which the host turns into one more model round.
//
// Design rules:
// - Fail open. Any error (no node:sqlite, missing db, unreadable row, bad
//   stdin, unreadable state) exits 0 with no output. A guard must never trap a
//   session.
// - Interactive sessions only. Subagents and side chats usually have no
//   TodoWrite tool; blocking them would burn the host's stop-hook budget.
// - Plan mode is left alone; ExitPlanMode is the intended end of that flow.
// - One reminder per turn: the host sends stopHookActive on every continuation
//   after the first, and those are waved through. Without this a turn that ends
//   with deliberately unfinished items (a subagent still running, a commit
//   awaiting approval) costs three extra model rounds for nothing.
// - One reminder per unchanged list: the unfinished items are fingerprinted and
//   remembered per session. If the next stop sees the same fingerprint within
//   24 hours, the model has already been told and chose to keep them open, so it
//   stops. Any change to the list (an item completed, dropped, or added) is a new
//   reminder. The state file holds only hashes and timestamps, never todo text.
//
// Node >= 22.13 required for node:sqlite; older nodes take the fail-open path.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const MAX_LISTED = 10;
const CONTENT_MAX = 120;
const STATE_MAX_SESSIONS = 50;
const REPEAT_WINDOW_MS = 24 * 60 * 60 * 1000;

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

function stateFile() {
  if (process.env.TODO_GUARD_STATE_FILE) return process.env.TODO_GUARD_STATE_FILE;
  const dataDir =
    process.env.ZCODE_PLUGIN_DATA ||
    join(homedir(), ".zcode", "cli", "plugins", "data", "todo-guard");
  return join(dataDir, "stop-guard-state.json");
}

function readState(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeState(file, state) {
  const trimmed = Object.fromEntries(
    Object.entries(state)
      .sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0))
      .slice(0, STATE_MAX_SESSIONS),
  );
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.new-${process.pid}`;
  writeFileSync(temp, JSON.stringify(trimmed));
  renameSync(temp, file);
}

function fingerprint(rows) {
  const material = rows.map((row) => `${row.status}|${row.content}`).join("\n");
  return createHash("sha1").update(material).digest("hex").slice(0, 12);
}

async function main() {
  let input;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    return allow();
  }

  // Already reminded in this turn: the host would otherwise spend up to three
  // rounds on a model that has already answered.
  if (input?.stopHookActive ?? input?.stop_hook_active) return allow();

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

    // Same unfinished list as the last reminder, still recent: the model has
    // been told and decided to keep it open (waiting on a subagent, on the
    // user's approval). Stop nagging.
    const statePath = stateFile();
    const state = readState(statePath);
    const previous = state[sessionId];
    const print = fingerprint(rows);
    if (
      previous &&
      previous.fingerprint === print &&
      typeof previous.at === "number" &&
      Date.now() - previous.at < REPEAT_WINDOW_MS
    ) {
      return allow();
    }

    state[sessionId] = { fingerprint: print, at: Date.now() };
    try {
      writeState(statePath, state);
    } catch {
      // 状态写不进去也照常提醒一次；下次仍会提醒，不会漏。
    }

    const listed = rows
      .slice(0, MAX_LISTED)
      .map((row, i) => `${i + 1}. [${row.status}] ${oneLine(row.content, CONTENT_MAX)}`);
    const reasonLines = [`Stop hook：todo 列表里还有 ${rows.length} 项未完成：`, ...listed];
    if (rows.length > MAX_LISTED) {
      reasonLines.push(`…以及另外 ${rows.length - MAX_LISTED} 项`);
    }
    reasonLines.push(
      "",
      "请逐一处理：已经做完的用 TodoWrite 标记为 completed；已经不再需要的从列表中删除；确实无法推进的，说明原因后结束（同一份未完成项不会再次提醒）。",
    );
    return block(reasonLines.join("\n"));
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
