#!/usr/bin/env python3
"""Tests for plugins/dev-workflow/hooks/stop-run-check.mjs.

The Stop hook runs the repo's check script when the working tree is dirty and
the repo has one. It must stay silent (exit 0, no output) in every opt-out case,
block once with the script's tail in `reason` when the check fails, and never
block the same failure twice in a row or more than once per turn.

    python plugins/dev-workflow/tests/test-stop-run-check.py

Requires Python 3.8+, node and git. No third-party packages.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HOOK = Path(__file__).resolve().parent.parent / "hooks" / "stop-run-check.mjs"
HERE = Path(__file__).resolve().parent

FAILURES = []


def check(label, ok, detail=""):
    print(f"{'OK  ' if ok else 'FAIL'} {label}{(' — ' + detail) if detail else ''}")
    if not ok:
        FAILURES.append(label)


def find_node():
    for name in ("node", "node.exe"):
        found = shutil.which(name)
        if found:
            return found
    return None


NODE = find_node()


def make_repo(check_script=None, check_body="", tracked=True):
    """A throwaway git repo with a dirty tree; optionally a scripts/check.sh.

    The check script, when present, is committed before the tree is dirtied, so
    `tracked=False` leaves a genuinely clean tree.
    """
    repo = Path(tempfile.mkdtemp(prefix="stop-check-"))
    env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull)
    subprocess.run(["git", "init", "-q"], cwd=repo, env=env, check=True)
    (repo / "README.md").write_text("base\n", encoding="utf-8")
    subprocess.run(["git", "add", "README.md"], cwd=repo, env=env, check=True)
    if check_script:
        (repo / "scripts").mkdir(exist_ok=True)
        (repo / "scripts" / check_script).write_text(check_body, encoding="utf-8", newline="\n")
        subprocess.run(["git", "add", "scripts"], cwd=repo, env=env, check=True)
    subprocess.run(["git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"],
                   cwd=repo, env=env, check=True)
    if tracked:
        (repo / "README.md").write_text("base\nedited\n", encoding="utf-8")
    return repo


def run(repo, payload, *, raw_stdin=None, extra_env=None):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("ZCODE_", "DEVFLOW_"))}
    env["DEVFLOW_CHECK_STATE_FILE"] = str(repo / ".state.json")
    if extra_env:
        env.update(extra_env)
    stdin = raw_stdin if raw_stdin is not None else json.dumps(payload)
    return subprocess.run([NODE, str(HOOK)], input=stdin, capture_output=True, text=True,
                          encoding="utf-8", env=env, cwd=str(repo), timeout=60)


def payload(repo, **over):
    base = {"hookEventName": "Stop", "cwd": str(repo), "sessionId": "sess_test_" + repo.name[-8:]}
    base.update(over)
    return base


def decision_of(proc, label):
    check(f"{label}: exits 0", proc.returncode == 0, proc.stderr.strip()[:160])
    check(f"{label}: writes nothing to stderr", proc.stderr == "", proc.stderr[:160])
    out = proc.stdout.strip()
    if not out:
        return None
    try:
        parsed = json.loads(out)
    except json.JSONDecodeError:
        check(f"{label}: output is one JSON object", False, out[:160])
        return None
    check(f"{label}: output is one JSON object", proc.stdout.count("\n") <= 1, out[:160])
    return parsed


def silent_case(label, repo, *, raw_stdin=None, extra_env=None):
    proc = run(repo, payload(repo), raw_stdin=raw_stdin, extra_env=extra_env)
    parsed = decision_of(proc, label)
    check(f"{label}: silent", proc.stdout == "" and parsed is None, proc.stdout[:160])


def main():
    if not NODE:
        print("SKIP node not found on PATH")
        return 0

    # --- opt-out cases: all silent -------------------------------------------
    silent_case("no check script", make_repo(check_script=None))
    silent_case("clean tree", make_repo(check_script="check.sh", check_body="exit 1\n", tracked=False))
    silent_case("malformed stdin", make_repo(check_script="check.sh", check_body="exit 1\n"), raw_stdin="not json")
    silent_case("empty stdin", make_repo(check_script="check.sh", check_body="exit 1\n"), raw_stdin="")

    repo = make_repo(check_script="check.sh", check_body="exit 1\n")
    for label, over in (("continuation turn", {"stopHookActive": True}),
                        ("subagent session", {"sessionId": "sess_subagent_agent_abc"}),
                        ("plan mode", {"mode": "plan"})):
        proc = run(repo, payload(repo, **over))
        parsed = decision_of(proc, label)
        check(f"{label}: silent", proc.stdout == "" and parsed is None, proc.stdout[:160])

    # --- check passes: silent, and the script really ran ---------------------
    repo = make_repo(check_script="check.sh", check_body="echo ran > ran.txt; exit 0\n")
    silent_case("check passes", repo)
    check("check passes: script was executed", (repo / "ran.txt").exists())

    # --- check fails: one block with the tail in reason ----------------------
    repo = make_repo(check_script="check.sh",
                     check_body="echo 'lint: unused import in a.ts:3' >&2; echo 'type error in b.ts:9' >&2; exit 1\n")
    proc = run(repo, payload(repo))
    parsed = decision_of(proc, "check fails")
    check("check fails: decision is block", parsed is not None and parsed.get("decision") == "block", proc.stdout[:160])
    reason = (parsed or {}).get("reason", "")
    check("check fails: reason carries the script output", "unused import in a.ts:3" in reason and "type error in b.ts:9" in reason, reason[:200])
    check("check fails: reason names the exit code", "退出码 1" in reason, reason[:200])
    check("check fails: reason tells the model not to work around it", "不要绕开" in reason, reason[:200])
    check("check fails: state recorded", (repo / ".state.json").exists())

    # --- same failure again: silent (fingerprint unchanged) ------------------
    silent_case("same failure repeated", repo)

    # --- different failure: blocks again -------------------------------------
    (repo / "scripts" / "check.sh").write_text("echo 'a new problem' >&2; exit 2\n", encoding="utf-8", newline="\n")
    proc = run(repo, payload(repo))
    parsed = decision_of(proc, "new failure")
    check("new failure: blocks again", parsed is not None and parsed.get("decision") == "block", proc.stdout[:160])
    check("new failure: reason has the new output", "a new problem" in (parsed or {}).get("reason", ""))

    # --- check now passes after the fix: silent and state not consulted ------
    (repo / "scripts" / "check.sh").write_text("exit 0\n", encoding="utf-8", newline="\n")
    silent_case("fixed after block", repo)

    # --- candidate lookup: scripts/check (no extension) and .mjs -------------
    repo = make_repo(check_script="check", check_body="exit 1\n")
    proc = run(repo, payload(repo))
    check("scripts/check without extension is found", decision_of(proc, "check no-ext") is not None, proc.stdout[:120])

    repo = make_repo(check_script="check.mjs", check_body="console.error('from mjs'); process.exit(1);\n")
    proc = run(repo, payload(repo))
    parsed = decision_of(proc, "check.mjs")
    check("scripts/check.mjs runs with node", parsed is not None and "from mjs" in parsed.get("reason", ""), proc.stdout[:160])

    # --- explicit override wins over the conventional names -------------------
    repo = make_repo(check_script="check.sh", check_body="exit 1\n")
    (repo / "x.sh").write_text("echo 'override ran' >&2; exit 3\n", encoding="utf-8", newline="\n")
    proc = run(repo, payload(repo), extra_env={"DEVFLOW_CHECK_SCRIPT": str(repo / "x.sh")})
    parsed = decision_of(proc, "override")
    check("DEVFLOW_CHECK_SCRIPT overrides the lookup",
          parsed is not None and "override ran" in parsed.get("reason", "") and "退出码 3" in parsed.get("reason", ""),
          proc.stdout[:160])

    # --- a missing explicit script fails open --------------------------------
    proc = run(repo, payload(repo), extra_env={"DEVFLOW_CHECK_SCRIPT": str(repo / "nope.sh")})
    decision_of(proc, "explicit missing")
    check("explicit missing: silent", proc.stdout == "", proc.stdout[:120])

    # --- not a git repo with a check script: the check still runs -------------
    plain = Path(tempfile.mkdtemp(prefix="stop-check-nogit-"))
    (plain / "scripts").mkdir(exist_ok=True)
    (plain / "scripts" / "check.sh").write_text("echo 'no git repo' >&2; exit 1\n", encoding="utf-8", newline="\n")
    proc = run(plain, payload(plain))
    parsed = decision_of(proc, "no git repo")
    check("not a git repo: check still runs and blocks",
          parsed is not None and "no git repo" in parsed.get("reason", ""), proc.stdout[:160])

    # --- empty session id: still blocks, just without state ------------------
    repo = make_repo(check_script="check.sh", check_body="echo 'anon' >&2; exit 1\n")
    proc = run(repo, {"hookEventName": "Stop", "cwd": str(repo)})
    parsed = decision_of(proc, "no session id")
    check("no session id: blocks once", parsed is not None and parsed.get("decision") == "block", proc.stdout[:160])

    print()
    if FAILURES:
        print(f"{len(FAILURES)} FAILED: " + "; ".join(FAILURES[:6]))
        return 1
    print("all stop-run-check checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
