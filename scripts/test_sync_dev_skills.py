"""Exercise the synchronizer in a disposable user profile, without installing a task."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import sync_dev_skills as sync


class SyncTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.store = self.home / "state"
        self.cli = self.home / ".zcode/cli"
        self.plugins = self.cli / "plugins"
        self.plugins.mkdir(parents=True)
        self.config = self.cli / "config.json"
        self.config.write_text(json.dumps({"plugins": {"enabledPlugins": {sync.ID: True}}}))
        self.registry = self.plugins / "installed_plugins.json"
        self.targets = [self.home / app / "skills" for app in (".nexon", ".codex")]
        for root in self.targets:
            root.mkdir(parents=True)
        self.install("0.12.0")

    def install(self, version):
        plugin = self.plugins / "cache/zcode-plugin/dev-workflow" / version
        manifest = plugin / ".zcode-plugin/plugin.json"
        manifest.parent.mkdir(parents=True)
        manifest.write_text(json.dumps(dict(name="dev-workflow", version=version, skills="skills")))
        self.entry = dict(id=sync.ID, version=version, scope="user", installPath=str(plugin))
        self.registry.write_text(json.dumps({"plugins": [self.entry]}))
        self.source = plugin / "skills"
        for name in ("debug", "review"):
            folder = self.source / name
            folder.mkdir(parents=True)
            (folder / "SKILL.md").write_text(f"---\nname: {name}\ndescription: demo\n---\n{version}")
        (self.source / "review/references").mkdir()
        (self.source / "review/references/rules.md").write_text(version)

    def run_sync(self):
        sync.run(self.home, self.store)

    def test_update_and_noop(self):
        self.run_sync()
        self.install("0.13.0")
        self.run_sync()
        for root in self.targets:
            self.assertEqual((root / "review/references/rules.md").read_text(), "0.13.0")
        file = self.targets[0] / "debug/SKILL.md"
        stamp = file.stat().st_mtime_ns
        self.run_sync()
        self.assertEqual(file.stat().st_mtime_ns, stamp)
        self.assertFalse((self.home / ".agents").exists())

    def test_manual_edit_blocks_both_targets(self):
        self.run_sync()
        self.install("0.13.0")
        local = self.targets[1] / "review/notes.md"
        local.write_text("mine")
        with self.assertRaisesRegex(ValueError, "conflict"):
            self.run_sync()
        self.assertEqual(local.read_text(), "mine")
        self.assertIn("0.12.0", (self.targets[0] / "debug/SKILL.md").read_text())

    def test_disabled_or_redirected_source(self):
        self.entry["installPath"] = str(self.home)
        self.registry.write_text(json.dumps({"plugins": [self.entry]}))
        with self.assertRaises(ValueError):
            self.run_sync()
        self.config.write_text('{"plugins":{"enabledPlugins":{}}}')
        with self.assertRaises(ValueError):
            self.run_sync()
        self.assertFalse((self.targets[0] / "review").exists())

    def test_incomplete_upgrade(self):
        self.run_sync()
        self.install("0.13.0")
        (self.source / "review/SKILL.md").unlink()
        with self.assertRaises(ValueError):
            self.run_sync()
        self.assertIn("0.12.0", (self.targets[0] / "debug/SKILL.md").read_text())

    def test_truncated_entry_is_rejected(self):
        (self.source / "debug/SKILL.md").write_text("---\nname: debug\n")
        with self.assertRaisesRegex(ValueError, "incomplete"):
            self.run_sync()
        self.assertFalse((self.targets[0] / "debug").exists())

    def test_first_run_never_claims_unrelated_skill(self):
        local = self.targets[0] / "debug"
        local.mkdir()
        (local / "SKILL.md").write_text("different")
        with self.assertRaisesRegex(ValueError, "conflict"):
            self.run_sync()
        self.assertEqual((local / "SKILL.md").read_text(), "different")

    def test_same_version_change_and_new_reference(self):
        self.run_sync()
        (self.source / "debug/extra.md").write_text("new")
        self.run_sync()
        for root in self.targets:
            self.assertEqual((root / "debug/extra.md").read_text(), "new")

    def test_removed_skill_is_preserved(self):
        self.run_sync()
        (self.source / "debug").rename(self.home / "retired")
        with self.assertRaisesRegex(ValueError, "missing"):
            self.run_sync()
        self.assertTrue((self.targets[0] / "debug/SKILL.md").exists())

    def test_rollback_if_second_destination_is_busy(self):
        self.run_sync()
        self.install("0.13.0")
        rename = Path.rename
        def simulate_busy(path, other):
            if path == self.targets[1] / "debug":
                raise PermissionError("locked")
            return rename(path, other)
        with patch.object(Path, "rename", simulate_busy), self.assertRaises(PermissionError):
            self.run_sync()
        self.assertEqual(list(self.store.glob("batch-*")), [])
        for root in self.targets:
            self.assertIn("0.12.0", (root / "debug/SKILL.md").read_text())
        self.run_sync()

    def test_last_moment_save_is_not_lost(self):
        self.run_sync()
        self.install("0.13.0")
        local = self.targets[0] / "debug"
        rename = Path.rename
        def late_edit(path, other):
            if path == local:
                (path / "user-note.txt").write_text("mine")
            return rename(path, other)
        with patch.object(Path, "rename", late_edit), self.assertRaisesRegex(ValueError, "conflict"):
            self.run_sync()
        self.assertEqual((local / "user-note.txt").read_text(), "mine")
        self.assertIn("0.12.0", (local / "SKILL.md").read_text())


if __name__ == "__main__":
    unittest.main()
