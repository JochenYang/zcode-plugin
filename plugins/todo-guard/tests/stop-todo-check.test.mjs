// Regression tests for hooks/stop-todo-check.mjs.
//
// Each case builds a throwaway sqlite session store shaped like the real
// ZCode one (session + todo tables), feeds the hook the JSON a real Stop
// event would carry, and checks whether it blocks. Nothing touches the real
// ~/.zcode database or the real reminder state: ZCODE_SESSION_DB_PATH and
// TODO_GUARD_STATE_FILE point the hook at fixtures.
//
//   node --test plugins/todo-guard/tests/*.test.mjs

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const HOOK = fileURLToPath(new URL("../hooks/stop-todo-check.mjs", import.meta.url));

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), "todo-guard-test-"));
  const dbPath = join(dir, "db.sqlite");
  const statePath = join(dir, "state.json");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    create table session (
      id text primary key,
      project_id text not null default 'p',
      slug text not null default 's',
      directory text not null default '/tmp',
      title text not null default 't',
      version text not null default '0',
      time_created integer not null default 0,
      time_updated integer not null default 0,
      task_type text not null default 'interactive',
      parent_id text
    );
    create table todo (
      session_id text not null,
      content text not null,
      status text not null,
      priority text not null default 'medium',
      position integer not null,
      time_created integer not null default 0,
      time_updated integer not null default 0,
      primary key(session_id, position)
    );
  `);
  return {
    dbPath,
    statePath,
    cleanup() {
      try {
        db.close();
      } catch {
        // already closed
      }
      rmSync(dir, { recursive: true, force: true });
    },
    addSession(id, { taskType = "interactive", parentId = null } = {}) {
      db.prepare("insert into session (id, task_type, parent_id) values (?, ?, ?)").run(
        id,
        taskType,
        parentId,
      );
    },
    addTodo(sessionId, position, status, content) {
      db.prepare(
        "insert into todo (session_id, content, status, position) values (?, ?, ?, ?)",
      ).run(sessionId, content, status, position);
    },
    setStatus(sessionId, position, status) {
      db.prepare("update todo set status = ? where session_id = ? and position = ?").run(
        status,
        sessionId,
        position,
      );
    },
    env() {
      return { ZCODE_SESSION_DB_PATH: dbPath, TODO_GUARD_STATE_FILE: statePath };
    },
  };
}

function runHook(payload, env = {}) {
  const proc = spawnSync(process.execPath, [HOOK], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  assert.equal(proc.status, 0, `hook must always exit 0, got ${proc.status}: ${proc.stderr}`);
  const out = (proc.stdout || "").trim();
  return out === "" ? null : JSON.parse(out);
}

function payloadFor(extra = {}) {
  return {
    hook_event_name: "Stop",
    hookEventName: "Stop",
    sessionId: "sess_test",
    session_id: "sess_test",
    mode: "build",
    permission_mode: "build",
    stopHookActive: false,
    toolCallCount: 3,
    ...extra,
  };
}

// A hook run with no state file at all must behave like a first reminder.
const NO_STATE = join(tmpdir(), "todo-guard-no-state", "state.json");

test("blocks when the session has an unfinished todo", () => {
  const fx = makeFixture();
  fx.addSession("sess_test");
  fx.addTodo("sess_test", 0, "completed", "done item");
  fx.addTodo("sess_test", 1, "in_progress", "write the parser");
  fx.addTodo("sess_test", 2, "pending", "add tests");
  const out = runHook(payloadFor(), fx.env());
  assert.equal(out?.decision, "block");
  assert.match(out.reason, /write the parser/);
  assert.match(out.reason, /add tests/);
  assert.doesNotMatch(out.reason, /done item/);
  fx.cleanup();
});

test("allows when every todo is completed", () => {
  const fx = makeFixture();
  fx.addSession("sess_test");
  fx.addTodo("sess_test", 0, "completed", "done");
  assert.equal(runHook(payloadFor(), fx.env()), null);
  fx.cleanup();
});

test("allows when the session has no todos at all", () => {
  const fx = makeFixture();
  fx.addSession("sess_test");
  assert.equal(runHook(payloadFor(), fx.env()), null);
  fx.cleanup();
});

test("allows subagents and side chats even with unfinished todos", () => {
  for (const taskType of ["subagent_child", "workflow_child", "selection_side_chat"]) {
    const fx = makeFixture();
    fx.addSession("sess_test", { taskType });
    fx.addTodo("sess_test", 0, "in_progress", "unfinished work");
    assert.equal(runHook(payloadFor(), fx.env()), null, `task_type=${taskType} must be allowed`);
    fx.cleanup();
  }
});

test("allows a child session with a parent even if flagged interactive", () => {
  const fx = makeFixture();
  fx.addSession("sess_test", { taskType: "interactive", parentId: "sess_parent" });
  fx.addTodo("sess_test", 0, "in_progress", "unfinished work");
  assert.equal(runHook(payloadFor(), fx.env()), null);
  fx.cleanup();
});

test("allows an unknown session id", () => {
  const fx = makeFixture();
  assert.equal(runHook(payloadFor(), fx.env()), null);
  fx.cleanup();
});

test("allows in plan mode", () => {
  const fx = makeFixture();
  fx.addSession("sess_test");
  fx.addTodo("sess_test", 0, "in_progress", "unfinished work");
  const out = runHook(payloadFor({ mode: "plan", permission_mode: "plan" }), fx.env());
  assert.equal(out, null);
  fx.cleanup();
});

test("allows when the database path does not exist", () => {
  const out = runHook(payloadFor(), {
    ZCODE_SESSION_DB_PATH: join(tmpdir(), "todo-guard-no-such-db.sqlite"),
    TODO_GUARD_STATE_FILE: NO_STATE,
  });
  assert.equal(out, null);
});

test("allows on malformed stdin", () => {
  const out = runHook("not json at all", {
    ZCODE_SESSION_DB_PATH: "/nonexistent/db.sqlite",
    TODO_GUARD_STATE_FILE: NO_STATE,
  });
  assert.equal(out, null);
});

test("allows when sessionId is missing", () => {
  const out = runHook({ mode: "build" }, {
    ZCODE_SESSION_DB_PATH: "/nonexistent/db.sqlite",
    TODO_GUARD_STATE_FILE: NO_STATE,
  });
  assert.equal(out, null);
});

test("allows every continuation after the first reminder in a turn", () => {
  const fx = makeFixture();
  fx.addSession("sess_test");
  fx.addTodo("sess_test", 0, "pending", "write tests");
  const out = runHook(payloadFor({ stopHookActive: true, stop_hook_active: true }), fx.env());
  assert.equal(out, null);
  fx.cleanup();
});

test("stays quiet when the unfinished list has not changed since the last reminder", () => {
  const fx = makeFixture();
  fx.addSession("sess_test");
  fx.addTodo("sess_test", 0, "pending", "write tests");
  assert.equal(runHook(payloadFor(), fx.env())?.decision, "block");
  // The model answered and kept the item open: no second reminder.
  assert.equal(runHook(payloadFor(), fx.env()), null);
  fx.cleanup();
});

test("reminds again when the unfinished list changed", () => {
  const fx = makeFixture();
  fx.addSession("sess_test");
  fx.addTodo("sess_test", 0, "pending", "write tests");
  assert.equal(runHook(payloadFor(), fx.env())?.decision, "block");
  fx.addTodo("sess_test", 1, "in_progress", "run the suite");
  assert.equal(runHook(payloadFor(), fx.env())?.decision, "block");
  fx.cleanup();
});

test("reminds again when an item was completed since the last reminder", () => {
  const fx = makeFixture();
  fx.addSession("sess_test");
  fx.addTodo("sess_test", 0, "pending", "write tests");
  fx.addTodo("sess_test", 1, "pending", "run the suite");
  assert.equal(runHook(payloadFor(), fx.env())?.decision, "block");
  assert.equal(runHook(payloadFor(), fx.env()), null);
  fx.setStatus("sess_test", 0, "completed");
  assert.equal(runHook(payloadFor(), fx.env())?.decision, "block");
  fx.cleanup();
});

test("reminds again once the last reminder is older than a day", () => {
  const fx = makeFixture();
  fx.addSession("sess_test");
  fx.addTodo("sess_test", 0, "pending", "write tests");
  assert.equal(runHook(payloadFor(), fx.env())?.decision, "block");
  const state = JSON.parse(readFileSync(fx.statePath, "utf8"));
  state.sess_test.at = Date.now() - 25 * 60 * 60 * 1000;
  writeFileSync(fx.statePath, JSON.stringify(state));
  assert.equal(runHook(payloadFor(), fx.env())?.decision, "block");
  fx.cleanup();
});

test("reminds when the state file is unreadable", () => {
  const fx = makeFixture();
  fx.addSession("sess_test");
  fx.addTodo("sess_test", 0, "pending", "write tests");
  writeFileSync(fx.statePath, "{ not json");
  assert.equal(runHook(payloadFor(), fx.env())?.decision, "block");
  fx.cleanup();
});

test("keeps the state file free of todo text", () => {
  const fx = makeFixture();
  fx.addSession("sess_test");
  fx.addTodo("sess_test", 0, "pending", "a very recognisable todo title");
  runHook(payloadFor(), fx.env());
  const raw = readFileSync(fx.statePath, "utf8");
  assert.doesNotMatch(raw, /recognisable todo title/);
  assert.match(raw, /fingerprint/);
  fx.cleanup();
});

test("caps the listing at ten items and reports the overflow", () => {
  const fx = makeFixture();
  fx.addSession("sess_test");
  for (let i = 0; i < 12; i += 1) {
    fx.addTodo("sess_test", i, "pending", `task number ${i}`);
  }
  const out = runHook(payloadFor(), fx.env());
  assert.equal(out?.decision, "block");
  assert.match(out.reason, /12 项未完成/);
  assert.match(out.reason, /另外 2 项/);
  assert.match(out.reason, /task number 9/);
  assert.doesNotMatch(out.reason, /task number 10/);
  fx.cleanup();
});

test("reads the real default database read-only when ZCODE_SESSION_DB_PATH is unset", () => {
  // No assertion on content: just proves the hook never crashes on the real path.
  const proc = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payloadFor({ sessionId: "sess_definitely_not_here" })),
    encoding: "utf8",
    env: { ...process.env, TODO_GUARD_STATE_FILE: NO_STATE },
  });
  assert.equal(proc.status, 0);
});
