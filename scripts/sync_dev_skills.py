"""Mirror the enabled user-scoped ZCode dev-workflow installation on Windows.

Run with Python 3.12+ and -I -B. Never load code from the plugin or from a repo.
"""
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tempfile
import time

ID = "dev-workflow@zcode-plugin"


def checked(path: Path) -> Path:
    """Reject redirected roots and children, including broken Windows junctions."""
    for part in (*reversed(path.parents), path):
        try:
            info = part.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise ValueError(f"redirected path: {part}")
    return path


def read_json(path: Path) -> dict:
    obj = json.loads(checked(path).read_text(encoding="utf-8-sig"))
    if not isinstance(obj, dict):
        raise ValueError(f"invalid object: {path}")
    return obj


def write_json(path: Path, data: dict):
    checked(path)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                     delete=False) as out:
        json.dump(data, out, ensure_ascii=False, indent=2)
    try:
        Path(out.name).replace(checked(path))
    finally:
        Path(out.name).unlink(missing_ok=True)


def installed(home: Path) -> tuple[str, Path]:
    cli = home / ".zcode/cli"
    if read_json(cli / "config.json")["plugins"]["enabledPlugins"].get(ID) is not True:
        raise ValueError("ZCode dev-workflow is disabled")
    plugins = cli / "plugins"
    entries = [p for p in read_json(plugins / "installed_plugins.json")["plugins"]
               if p.get("id") == ID and p.get("scope") == "user"]
    if len(entries) != 1:
        raise ValueError("expected one installed dev-workflow user plugin")
    version = entries[0]["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?", version):
        raise ValueError("invalid installed version")
    plugin = checked(plugins / "cache/zcode-plugin/dev-workflow" / version)
    if Path(entries[0]["installPath"]) != plugin:
        raise ValueError("unexpected plugin location")
    manifest = read_json(plugin / ".zcode-plugin/plugin.json")
    if (manifest["name"], manifest["version"], manifest["skills"]) != ("dev-workflow", version, "skills"):
        raise ValueError("plugin manifest mismatch")
    return version, checked(plugin / "skills")


def fingerprint(root: Path) -> str:
    checked(root)
    digest = hashlib.sha256()
    def visit(folder: Path):
        for item in sorted(folder.iterdir()):
            info = item.lstat()
            if item.is_symlink() or getattr(info, "st_file_attributes", 0) & 0x400:
                raise ValueError(f"link in skill: {item}")
            digest.update(item.relative_to(root).as_posix().encode() + b"\0")
            if stat.S_ISDIR(info.st_mode):
                digest.update(b"D")
                visit(item)
            elif stat.S_ISREG(info.st_mode):
                digest.update(b"F" + hashlib.sha256(item.read_bytes()).digest())
            else:
                raise ValueError(f"unexpected file: {item}")
    visit(root)
    return digest.hexdigest()


def inventory(source: Path) -> dict:
    result = {}
    for folder in sorted(source.iterdir()):
        checked(folder)
        if not folder.is_dir():
            continue
        name = folder.name
        if not re.fullmatch("[a-z0-9]+(?:-[a-z0-9]+)*", name):
            raise ValueError(f"unexpected skill name: {name}")
        entry = checked(folder / "SKILL.md")
        # Only guard against partial copies. The host owns YAML interpretation.
        text = entry.read_text(encoding="utf-8-sig") if entry.is_file() else ""
        if not text.startswith("---\n") or not text.partition("\n---\n")[2].strip():
            raise ValueError(f"incomplete skill: {folder}")
        result[name] = fingerprint(folder)
    if not result:
        raise ValueError("empty source")
    return result


@contextmanager
def exclusive(store: Path, name: str = "sync.lock"):
    # File locks release even if Windows terminates a scheduled run.
    import msvcrt
    with checked(store / name).open("a+b") as lock:
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        try:
            yield
        finally:
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)


def run(home: Path, store: Path) -> dict:
    checked(store).mkdir(parents=True, exist_ok=True)
    with exclusive(store):
        return sync(home, store)


def sync(home: Path, store: Path) -> dict:
    version, source = installed(home)
    current = inventory(source)
    state = checked(store / "state.json")
    previous = read_json(state) if state.exists() else {}
    managed = previous.get("skills", {})
    if managed.keys() - current.keys():
        raise ValueError(f"source missing previously managed skills: {sorted(managed.keys() - current.keys())}")
    changes = []
    conflicts = []
    for agent in (".nexon", ".codex"):
        dest = checked(home / agent / "skills")
        if not dest.is_dir():
            raise ValueError(f"missing destination: {dest}")
        for name, expected in current.items():
            target = checked(dest / name)
            old = fingerprint(target) if target.exists() else None
            if old == expected:
                continue
            if old is not None and old != managed.get(name):
                conflicts.append(str(target))
            else:
                changes.append((target, old))
    if conflicts:
        raise ValueError("local conflict: " + ", ".join(conflicts))

    summary = dict(version=version, count=len(current), changed=len(changes))
    if not changes and previous == dict(version=version, skills=current):
        return summary
    # One local volume. Stage and verify all changed directories before moving any live one.
    batch = Path(tempfile.mkdtemp(prefix="batch-", dir=store))
    if batch.parent != store or not batch.name.startswith("batch-"):
        raise ValueError("unexpected staging path")
    moved = []
    try:
        for i, (target, old) in enumerate(changes):
            staged = batch / f"new-{i}"
            shutil.copytree(source / target.name, staged, symlinks=True)
            if fingerprint(staged) != current[target.name]:
                raise ValueError(f"source changed during copy: {target.name}")
        if installed(home) != (version, source) or inventory(source) != current:
            raise ValueError("plugin changed during sync")
        for i, (target, old) in enumerate(changes):
            backup = batch / f"old-{i}"
            if old is not None:
                if fingerprint(target) != old:
                    raise ValueError(f"late conflict: {target}")
                target.rename(backup)
            moved.append((target, backup, batch / f"new-{i}"))
            if old is not None and fingerprint(backup) != old:
                raise ValueError(f"concurrent save conflict: {target}")
            checked(batch / f"new-{i}").rename(checked(target))
        for (target, backup, _), (_, old) in zip(moved, changes, strict=True):
            if old is not None and fingerprint(backup) != old:
                raise ValueError(f"backup conflict: {target}")
            if fingerprint(target) != current[target.name]:
                raise ValueError(f"verification failed: {target}")
        write_json(state, dict(version=version, skills=current))
    except Exception:
        # Only discard staging after rollback succeeds. Keep any unexpected edits.
        keep = False
        for target, backup, staged in reversed(moved):
            if not staged.exists():
                target.rename(staged)
            if backup.exists():
                backup.rename(target)
            if fingerprint(staged) != current[target.name]:
                keep = True
        if not keep:
            shutil.rmtree(checked(batch))
        raise
    shutil.rmtree(checked(batch))
    return summary


def once(store: Path) -> int:
    try:
        result = run(Path.home(), store)
    except Exception as exc:
        result = {"error": f"{type(exc).__name__}: {exc}"}
    if sys.stdout:
        print(json.dumps(result, ensure_ascii=False))
    stamp = dict(time=datetime.now(timezone.utc).isoformat(), pid=os.getpid(), **result)
    write_json(store / "last-run.json", stamp)
    if result.get("changed"):
        write_json(store / "last-change.json", stamp)
    return int("error" in result)


def main() -> int:
    store = Path(os.environ["LOCALAPPDATA"]) / "ZCodeDevWorkflow"
    checked(store).mkdir(parents=True, exist_ok=True)
    if sys.argv[1:] == []:
        return once(store)
    if sys.argv[1:] != ["--watch"]:
        raise SystemExit("usage: sync_dev_skills.py [--watch]")
    with exclusive(store, "watch.lock"):
        # The shortcut runs once on sign-in. A stop marker also suppresses future starts.
        while not (store / "stop").exists():
            try:
                once(store)
            except OSError as exc:
                # Even the status location may be temporarily locked or out of space.
                if sys.stderr:
                    print(f"Cannot save sync status: {exc}", file=sys.stderr)
            time.sleep(60)
    return 0


if __name__ == "__main__":
    sys.exit(main())
