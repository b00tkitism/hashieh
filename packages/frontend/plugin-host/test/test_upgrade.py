"""Use tiny local trees so failures cannot modify the real fork or require a network."""

import sys
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from upgrade import HOST, PROJECT, git, rehearse, replay


VERSION = "  MARKETING_VERSION = 1.0;\n"
BRAND = "  PRODUCT_BUNDLE_IDENTIFIER = app.affine.pro;\n"
FORK = "  PRODUCT_BUNDLE_IDENTIFIER = org.example.fork;\n"


class UpgradeTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name)
        git(self.repo, "init", "-b", "source")
        self.base = self.commit({PROJECT: VERSION + BRAND, "editor": "original\n"})
        self.commit({HOST + "package.json": "{}\n", "yarn.lock": "registered\n"})
        self.commit({HOST + "test/seams.test.mjs": "test\n", "editor": "hook\n"})
        self.release = self.commit({HOST + "test/shift.test.mjs": "test\n", PROJECT: VERSION + FORK})

    def commit(self, files):
        for path, body in files.items():
            file = self.repo / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(body)
        git(self.repo, "add", ".")
        git(self.repo, "commit", "-m", "Fixture")
        return git(self.repo, "rev-parse", "HEAD")

    def upstream(self, edits):
        git(self.repo, "switch", "--detach", self.base)
        target = self.commit(edits)
        git(self.repo, "switch", "source")
        return target

    def tearDown(self):
        self.assertEqual(git(self.repo, "rev-parse", "HEAD"), self.release)
        self.assertEqual(git(self.repo, "branch", "--show-current"), "source")
        self.assertFalse((self.repo / ".git/CHERRY_PICK_HEAD").exists())

    def test_exact_replay_leaves_refs_untouched(self):
        before = git(self.repo, "show-ref")
        report = rehearse(self.repo, self.base)
        self.assertEqual(report["tree"], git(self.repo, "rev-parse", "HEAD^{tree}"))
        self.assertEqual(git(self.repo, "show-ref"), before)

    def test_numeric_version_and_branding(self):
        next_version = VERSION.replace("1.0", "1.1")
        target = self.upstream({PROJECT: next_version + BRAND})
        branch = "ext-upgrade-example"
        report = rehearse(self.repo, target, branch)
        self.assertTrue(report["stages"][2]["reconciled_versions"])
        self.assertEqual(git(self.repo, "show", branch + ":" + PROJECT),
                         (next_version + FORK).rstrip())
        self.assertEqual(git(self.repo, "rev-parse", branch + "~3"), target)
        with self.assertRaisesRegex(RuntimeError, "already exists"):
            rehearse(self.repo, target, branch)

    def test_conflicts_stop_at_affected_stage(self):
        for stage, edits in [
            ("host", {"yarn.lock": "collision\n"}),
            ("seams", {"editor": "upstream\n"}),
            ("distribution", {PROJECT: VERSION + BRAND.replace("app.", "next.")}),
            ("distribution", {PROJECT: VERSION.replace("1.0", "variable") + BRAND}),
        ]:
            target = self.upstream(edits)
            with self.assertRaisesRegex(RuntimeError, "Stopped at " + stage):
                rehearse(self.repo, target, "ext-upgrade-stopped")
            self.assertIsNone(git(self.repo, "show-ref", "--verify", "--quiet",
                                  "refs/heads/ext-upgrade-stopped", check=False))

    def test_dirty_source_and_invalid_branch(self):
        for branch in ("source", "ext-upgrade-..", "ext-upgrade-foo/bar"):
            with self.assertRaises(RuntimeError):
                rehearse(self.repo, self.base, branch)
        (self.repo / "editor").write_text("unfinished\n")
        with self.assertRaisesRegex(RuntimeError, "tracked changes"):
            rehearse(self.repo, self.base)
        self.assertEqual((self.repo / "editor").read_text(), "unfinished\n")

    def test_upstream_pin_can_be_reused_after_branch_advances(self):
        upstream = self.repo.parent / (self.repo.name + "-upstream")
        with TemporaryDirectory(dir=self.repo.parent, prefix=upstream.name) as remote:
            git(self.repo, "clone", "--no-local", ".", remote)
            git(remote, "switch", "-c", "canary", self.base)
            git(remote, "commit", "--allow-empty", "-m", "New upstream")
            git(remote, "tag", "-a", "preview", "-m", "Preview")
            pinned = git(remote, "rev-parse", "HEAD")
            with patch("upgrade.UPSTREAM", remote):
                refs = git(self.repo, "show-ref")
                report = rehearse(self.repo, "canary")
                self.assertEqual(report["target"], pinned)
                self.assertEqual(rehearse(self.repo, "refs/tags/preview"), report)
                git(remote, "commit", "--allow-empty", "-m", "Advance")
                self.assertEqual(rehearse(self.repo, pinned), report)
                self.assertNotEqual(rehearse(self.repo, "canary")["target"], pinned)
                self.assertEqual(git(self.repo, "show-ref"), refs)
                self.assertIsNone(git(self.repo, "cat-file", "-e", pinned, check=False))

    def test_ref_replaced_during_fetch_stops_before_replay(self):
        with TemporaryDirectory() as remote:
            git(self.repo, "clone", "--no-local", ".", remote)
            git(remote, "switch", "-c", "canary", self.base)
            git(remote, "commit", "--allow-empty", "-m", "Pinned")

            def replace(repo, *args, **kwargs):
                result = git(repo, *args, **kwargs)
                if args[0] == "ls-remote":
                    git(remote, "commit", "--amend", "--allow-empty", "-m", "Replaced")
                return result

            before = git(self.repo, "show-ref")
            with patch("upgrade.UPSTREAM", remote), patch("upgrade.git", replace):
                with self.assertRaisesRegex(RuntimeError, "Upstream changed"):
                    rehearse(self.repo, "canary", "ext-upgrade-moving")
            self.assertEqual(git(self.repo, "show-ref"), before)

    def test_retaining_a_candidate_never_replaces_a_concurrent_branch(self):
        branch = "ext-upgrade-race"

        def reserve(*args):
            report = replay(*args)
            git(self.repo, "branch", branch, self.base)
            return report

        with patch("upgrade.replay", reserve), self.assertRaisesRegex(RuntimeError, "exists"):
            rehearse(self.repo, self.base, branch)
        self.assertEqual(git(self.repo, "rev-parse", branch), self.base)

    def test_source_edit_during_replay_stops_branch_creation(self):
        def edit(*args):
            report = replay(*args)
            (self.repo / "editor").write_text("new work\n")
            return report

        before = git(self.repo, "show-ref")
        with patch("upgrade.replay", edit), self.assertRaisesRegex(RuntimeError, "Source changed"):
            rehearse(self.repo, self.base, "ext-upgrade-unsafe")
        self.assertEqual(git(self.repo, "show-ref"), before)
        self.assertEqual((self.repo / "editor").read_text(), "new work\n")

    def test_unknown_sha_cannot_create_a_candidate(self):
        before = git(self.repo, "show-ref")
        with patch("upgrade.UPSTREAM", str(self.repo)), self.assertRaises(RuntimeError):
            rehearse(self.repo, "1" * 40, "ext-upgrade-missing")
        self.assertEqual(git(self.repo, "show-ref"), before)

    def test_rejects_unexpected_stage_and_non_forward_base(self):
        git(self.repo, "switch", "--orphan", "other")
        target = self.commit({"file": "unrelated\n"})
        git(self.repo, "switch", "source")
        with self.assertRaisesRegex(RuntimeError, "descendant"):
            rehearse(self.repo, target)
        git(self.repo, "switch", "-c", "extra")
        try:
            self.commit({"another": "fourth commit\n"})
            with self.assertRaisesRegex(RuntimeError, "host boundary"):
                rehearse(self.repo, self.base, allow_divergent=True)
        finally:
            git(self.repo, "switch", "source")


if __name__ == "__main__":
    unittest.main()
