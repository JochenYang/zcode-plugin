#!/usr/bin/env node
// Stop hook: run the repo's check script before a turn ends, when the repo has
// one and the working tree is dirty.
//
// Why this exists: a model can end a turn with a red check script because it
// never ran it, or ran it before its last edit. Reading the script's own output
// back into the turn is cheaper than a review round that finds the same thing.
//
// Design rules (ported from the upstream Kimi hook, adapted to the ZCode Stop
// contract):
// - Opt-in by convention: the repo must have a check script, otherwise exit 0.
//   Read-only Q&A turns and repos without a script are untouched.
// - Dirty tree only: `git status --porcelain` empty means nothing to check.
// - Fail open. Any error (bad stdin, missing bash, spawn error, not a git repo)
//   exits 0 with no output. A guard must never trap a session.
// - One block per turn: the host sends stopHookActive on every continuation
//   after the first; those are waved through. (todo-guard 0.1.0 learned this the
//   expensive way: 460 wasted model rounds across 11 sessions.)
// - One block per unchanged failure: the failing output is fingerprinted and
//   remembered per session for 24 hours. If the model saw the same failure and
//   stopped again, it has decided not to fix it (or cannot); do not loop.
// - Interactive sessions only: subagents inherit hooks and would otherwise each
//   pay for the repo's check on their own last turn.
//
// The check script is looked up, first match wins:
//   1. $DEVFLOW_CHECK_SCRIPT (absolute path)
//   2. scripts/check.sh, scripts/check (POSIX sh), scripts/check.mjs, scripts/check.py
// Non-shell scripts are run with their own interpreter. A script that exceeds
// the timeout counts as a failure.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

const CHECK_TIMEOUT_MS = 280_000;
const OUTPUT_TAIL_LINES = 80;
const OUTPUT_TAIL_CHARS = 8000;
const MAX_BUFFER = 32 * 1024 * 1024;
const REPEAT_WINDOW_MS = 24 * 60 * 60 * 1000;
const STATE_MAX_SESSIONS = 50;

const CANDIDATES = [
  { file: "scripts/check.sh", runner: bashRunner },
  { file: "scripts/check", runner: bashRunner },
  { file: "scripts/check.mjs", runner: () => process.execPath },
  { file: "scripts/check.py", runner: pythonRunner },
];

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

function stateFile() {
  if (process.env.DEVFLOW_CHECK_STATE_FILE) return process.env.DEVFLOW_CHECK_STATE_FILE;
  const dataDir =
    process.env.ZCODE_PLUGIN_DATA ||
    join(homedir(), ".zcode", "cli", "plugins", "data", "dev-workflow");
  return join(dataDir, "stop-check-state.json");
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

function findBash() {
  const candidates = [];
  if (process.env.DEVFLOW_SHELL_PATH) candidates.push(process.env.DEVFLOW_SHELL_PATH);
  if (process.platform === "win32") {
    candidates.push(
      "C:/Program Files/Git/bin/bash.exe",
      "C:/Program Files/Git/usr/bin/bash.exe",
      "C:/Program Files (x86)/Git/bin/bash.exe",
    );
  } else {
    candidates.push("/bin/bash", "/usr/bin/bash");
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? "bash";
}

function bashRunner() {
  return findBash();
}

function pythonRunner() {
  if (process.env.DEVFLOW_PYTHON_PATH) return process.env.DEVFLOW_PYTHON_PATH;
  for (const name of process.platform === "win32" ? ["python", "python3", "py"] : ["python3", "python"]) {
    const probe = spawnSync(name, ["--version"], { encoding: "utf8", timeout: 5000 });
    if (!probe.error && probe.status === 0) return name;
  }
  return null;
}

function findCheckScript(cwd) {
  const explicit = process.env.DEVFLOW_CHECK_SCRIPT;
  if (explicit) {
    if (!existsSync(explicit)) return null;
    if (/\.(mjs|js)$/.test(explicit)) return { path: explicit, runner: () => process.execPath };
    if (/\.py$/.test(explicit)) return { path: explicit, runner: pythonRunner };
    return { path: explicit, runner: bashRunner };
  }
  for (const candidate of CANDIDATES) {
    const path = join(cwd, ...candidate.file.split("/"));
    if (existsSync(path)) return { path, runner: candidate.runner };
  }
  return null;
}

function hasChanges(cwd) {
  const git = spawnSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8", timeout: 15000 });
  // Not a git repo, or git unusable: let the check run rather than silently skip.
  if (git.error || git.status !== 0) return true;
  return git.stdout.trim().length > 0;
}

async function main() {
  let input;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    return allow();
  }

  // Already blocked once in this turn.
  if (input?.stopHookActive ?? input?.stop_hook_active) return allow();

  const mode = input?.mode ?? input?.permission_mode;
  if (mode === "plan") return allow();

  const cwd = input?.cwd ?? process.cwd();
  const script = findCheckScript(cwd);
  if (!script) return allow();
  if (!hasChanges(cwd)) return allow();

  // Subagents inherit this hook and would each pay for the repo's check.
  // Skip them: a subagent session is identified by its id shape or by a parent.
  const sessionId = input?.sessionId ?? input?.session_id;
  if (typeof sessionId === "string" && /^sess_subagent_/.test(sessionId)) return allow();

  const runner = script.runner();
  if (!runner) return allow();

  const result = spawnSync(runner, [script.path], {
    cwd,
    encoding: "utf8",
    timeout: CHECK_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
  });

  if (result.error) return allow();
  if (result.status === 0) return allow();

  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
  const tail = output
    .split("\n")
    .slice(-OUTPUT_TAIL_LINES)
    .join("\n")
    .slice(-OUTPUT_TAIL_CHARS);
  const print = createHash("sha1").update(tail).digest("hex").slice(0, 12);

  const statePath = stateFile();
  const state = readState(statePath);
  const previous = typeof sessionId === "string" ? state[sessionId] : undefined;
  // Same failure the model already saw, still recent: it has decided not to fix
  // it (or cannot). Stop looping.
  if (
    previous &&
    previous.fingerprint === print &&
    typeof previous.at === "number" &&
    Date.now() - previous.at < REPEAT_WINDOW_MS
  ) {
    return allow();
  }
  if (typeof sessionId === "string") {
    state[sessionId] = { fingerprint: print, at: Date.now() };
    try {
      writeState(statePath, state);
    } catch {
      // 状态写不进去也照常拦一次；下次仍会拦，不会漏。
    }
  }

  const what = result.signal ? `超时或被信号终止（${result.signal}）` : `退出码 ${result.status}`;
  const reasonLines = [
    `Stop hook：仓库的检查脚本失败了（${script.path}，${what}）。`,
    "",
    tail,
    "",
    "请修到它通过再结束；如果检查本身有问题、或你拿不到需要的东西，不要绕开它，停下来写清阻塞点（同一份失败不会再次提醒）。",
  ];
  return block(reasonLines.join("\n"));
}

main().catch(() => allow());
