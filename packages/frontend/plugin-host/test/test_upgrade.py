"""Use tiny local trees so failures cannot modify the real fork or require a network."""

import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from upgrade import (COUNTS, GENERATED, HOST, PATCHES, PROJECT, RESOURCES, git, rehearse, replay,
                     translation_counts)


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
        self.commit({HOST + "test/shift.test.mjs": "test\n", PROJECT: VERSION + FORK})
        # Published history only grows, and one later fix can span every layer.
        self.release = self.commit({HOST + "src/fix.ts": "fix\n", "chat": "fix\n",
                                    ".github/workflow": "fix\n"})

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
        self.assertEqual(git(self.repo, "rev-parse", branch + "~4"), target)
        with self.assertRaisesRegex(RuntimeError, "already exists"):
            rehearse(self.repo, target, branch)

    def test_conflicts_stop_at_affected_stage(self):
        for stage, edits in [
            ("host", {"yarn.lock": "collision\n"}),
            ("seams", {"editor": "upstream\n"}),
            ("distribution", {PROJECT: VERSION + BRAND.replace("app.", "next.")}),
            ("distribution", {PROJECT: VERSION.replace("1.0", "variable") + BRAND}),
            ("follow-up", {"chat": "upstream\n"}),
        ]:
            target = self.upstream(edits)
            with self.assertRaisesRegex(RuntimeError, "Stopped at " + stage):
                rehearse(self.repo, target, "ext-upgrade-stopped")
            self.assertIsNone(git(self.repo, "show-ref", "--verify", "--quiet",
                                  "refs/heads/ext-upgrade-stopped", check=False))

    def test_base_does_not_move_when_the_series_grows(self):
        for _ in range(3):
            report = rehearse(self.repo, None)
            self.assertEqual((report["base"], report["target"]), (self.base, self.base))
            self.assertEqual(report["tree"], git(self.repo, "rev-parse", "HEAD^{tree}"))
            names = [stage["stage"] for stage in report["stages"]]
            self.assertEqual(names[:3], ["host", "seams", "distribution"])
            self.assertEqual(set(names[3:]), {"follow-up"})
            self.assertEqual([stage["source"] for stage in report["stages"]],
                             git(self.repo, "rev-list", "--reverse", self.base + "..HEAD").split())
            self.release = self.commit({"later": str(len(names)), HOST + "src/later.ts": str(len(names))})

    def test_every_follow_up_reaches_the_candidate(self):
        target = self.upstream({"unrelated": "upstream\n"})
        branch = "ext-upgrade-complete"
        report = rehearse(self.repo, target, branch)
        self.assertEqual(report["base"], self.base)
        for path in (HOST + "package.json", HOST + "src/fix.ts", "chat", ".github/workflow", "unrelated"):
            self.assertIsNotNone(git(self.repo, "show", branch + ":" + path, check=False), path)

    def test_a_fix_that_upstream_already_has_stops_for_review(self):
        target = self.upstream({"chat": "fix\n"})
        with self.assertRaisesRegex(RuntimeError, "changed path set in follow-up"):
            rehearse(self.repo, target)

    def test_only_generated_translations_and_patches_may_end_lines_with_spaces(self):
        self.release = self.commit({GENERATED: "/**\n \n */\n",
                                    PATCHES + "yjs.patch": " a\n \n+b\n"})
        rehearse(self.repo, None)
        self.release = self.commit({"chat": "fix \n"})
        with self.assertRaisesRegex(RuntimeError, "chat:1: trailing whitespace"):
            rehearse(self.repo, None)

    def test_history_without_one_clear_base_is_refused(self):
        def attempt(message, target=None):
            with self.assertRaisesRegex(RuntimeError, message):
                rehearse(self.repo, target, allow_divergent=True)

        git(self.repo, "switch", "-c", "changed")
        try:
            git(self.repo, "switch", "-c", "side", "HEAD^")
            self.commit({"side": "side\n"})
            git(self.repo, "switch", "changed")
            git(self.repo, "merge", "--no-ff", "-m", "Merge", "side")
            attempt("linear")
            git(self.repo, "reset", "--hard", self.release)
            git(self.repo, "rm", "-q", HOST + "package.json")
            git(self.repo, "commit", "-m", "Remove")
            self.commit({HOST + "package.json": "{}\n"})
            attempt("exactly one commit")
            git(self.repo, "reset", "--hard", self.base)
            attempt("exactly one commit", self.base)
            self.commit({HOST + "package.json": "{}\n"})
            attempt("host, seams, distribution")
        finally:
            git(self.repo, "switch", "source")

    def translations(self, edits):
        """Move the fork onto translation files, then return an upstream edit of them."""
        def files(resources, counts):
            return {**{RESOURCES + name + ".json": json.dumps(body) for name, body in resources.items()},
                    COUNTS: json.dumps(counts, indent=2) + "\n"}

        git(self.repo, "switch", "-c", "translated", self.base)
        first = {"en": {"a": "a", "b": "b"}, "fr": {"a": "a"}, "fr-CA": {"b": "b"}}
        self.base = self.commit(files(first, {"en": 100, "fr": 50, "fr-CA": 100}))
        self.commit({HOST + "package.json": "{}\n"})
        fork = {**first, "en": {**first["en"], "c": "c"}}
        self.commit({HOST + "test/seams.test.mjs": "test\n",
                     **files(fork, {"en": 100, "fr": 34, "fr-CA": 67})})
        self.commit({HOST + "test/shift.test.mjs": "test\n"})
        git(self.repo, "branch", "-f", "source", "HEAD")
        git(self.repo, "switch", "source")
        self.release = git(self.repo, "rev-parse", "HEAD")
        return self.upstream(files({**first, **edits.get("resources", {})}, edits["counts"])
                             | edits.get("files", {}))

    def test_generated_translation_counts_are_recalculated(self):
        target = self.translations({"resources": {"fr": {"a": "a", "b": "b"}},
                                    "counts": {"en": 100, "fr": 100, "fr-CA": 100}})
        branch = "ext-upgrade-counts"
        report = rehearse(self.repo, target, branch)
        self.assertTrue(report["stages"][1]["recalculated_counts"])
        self.assertEqual(json.loads(git(self.repo, "show", branch + ":" + COUNTS)),
                         {"en": 100, "fr": 67, "fr-CA": 67})

    def test_a_conflict_beside_the_counts_still_stops(self):
        target = self.translations({"resources": {"en": {"a": "a", "b": "changed"}},
                                    "counts": {"en": 100, "fr": 51, "fr-CA": 100}})
        with self.assertRaisesRegex(RuntimeError, "(?s)Stopped at seams .*en.json"):
            rehearse(self.repo, target)

    def test_real_translation_counts_match_the_generator(self):
        root = Path(__file__).resolve().parents[4]
        self.assertEqual(translation_counts(root), (root / COUNTS).read_text())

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
        git(self.repo, "switch", "-c", "swapped", self.base)
        try:
            self.commit({HOST + "package.json": "{}\n", "editor": "hook\n"})
            self.commit({HOST + "test/seams.test.mjs": "test\n"})
            self.commit({HOST + "test/shift.test.mjs": "test\n"})
            with self.assertRaisesRegex(RuntimeError, "host boundary"):
                rehearse(self.repo, self.base)
        finally:
            git(self.repo, "switch", "source")


if __name__ == "__main__":
    unittest.main()
