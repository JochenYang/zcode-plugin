"""Constraints for skills shared across ZCode, Nexon and Codex."""
from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parents[1] / "plugins/dev-workflow/skills"


class Portability(unittest.TestCase):
    def test_no_host_paths_or_private_commands(self):
        entries = list(ROOT.glob("*/SKILL.md"))
        self.assertTrue(entries)
        for path in ROOT.rglob("*.md"):
            with self.subTest(file=path.relative_to(ROOT)):
                self.assertNotRegex(path.read_text(encoding="utf-8"),
                                    r"(?i)\.(?:zcode|codex|nexon|claude|agents)[/\\]|/handoff\b|\bSendMessage\b")

    def test_review_gate_and_protocol_are_bundled(self):
        self.assertTrue((ROOT / "review/scripts/review-gate.mjs").is_file())
        self.assertTrue((ROOT / "review/references/convergence-protocol.md").is_file())


if __name__ == "__main__":
    unittest.main()
