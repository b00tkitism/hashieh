"""Use tiny local trees so failures cannot modify the real fork or require a network."""

import contextlib
import io
import json
import shutil
import subprocess
import sys
from pathlib import Path
import tempfile
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

TOOL = str(Path(__file__).resolve().parents[1] / "upgrade.py")
sys.path.insert(0, str(Path(TOOL).parent))
from upgrade import (COUNTS, GENERATED, HOST, PARSER, PATCHES, PLUGIN_REFS, PROJECT, RESOURCES, RUST, SAVED,
                     NeedsPerson, annotate, check_parser_version, finish, fork_base, fork_series, git, go_on,
                     paths, raise_parser_version, rehearse, translation_counts)


VERSION = "  MARKETING_VERSION = 1.0;\n"
BRAND = "  PRODUCT_BUNDLE_IDENTIFIER = app.affine.pro;\n"
FORK = "  PRODUCT_BUNDLE_IDENTIFIER = org.example.fork;\n"
FORMULA = "const PARSER_VERSION: i32 = PLUGIN_PARSER_VERSION * 1_000_000 + AFFINE_PARSER_VERSION;\n"
NUMBERS = "const AFFINE_PARSER_VERSION: i32 = 3;\nconst PLUGIN_PARSER_VERSION: i32 = 1;\npub(super) " + FORMULA


class UpgradeTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name) / "fork"
        self.repo.mkdir()
        # Folders that wait for a person belong to this test.
        self.kept = Path(temp.name) / "kept"
        self.kept.mkdir()
        for replaced in (patch.object(tempfile, "tempdir", str(self.kept)),
                         contextlib.redirect_stdout(io.StringIO())):
            replaced.__enter__()
            self.addCleanup(replaced.__exit__, None, None, None)
        git(self.repo, "init", "-b", "source")
        self.base = self.commit({PROJECT: VERSION + BRAND, "editor": "original\n"})
        self.commit({HOST + "package.json": "{}\n", "yarn.lock": "registered\n"})
        self.commit({HOST + "test/seams.test.mjs": "test\n", "editor": "hook\n"})
        self.commit({HOST + "test/shift.test.mjs": "test\n", PROJECT: VERSION + FORK})
        # Published history only grows, and one later fix can span every layer.
        self.release = self.commit({HOST + "src/fix.ts": "fix\n", "chat": "fix\n",
                                    ".github/workflow": "fix\n"})

    def commit(self, files, *others):
        for path, body in files.items():
            file = self.repo / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(body)
        git(self.repo, "add", "--", *files, *others)
        git(self.repo, "commit", "-m", "Fixture")
        return git(self.repo, "rev-parse", "HEAD")

    def upstream(self, edits, after=None):
        git(self.repo, "switch", "--detach", after or self.base)
        target = self.commit(edits)
        git(self.repo, "switch", "source")
        return target

    def grow(self, *steps):
        """Replace the fork: the first files are AFFiNE's, the others are its commits."""
        git(self.repo, "switch", "-c", "grown", self.base)
        self.base = self.commit(steps[0])
        first = [{HOST + "package.json": "{}\n"}, {HOST + "test/seams.test.mjs": "test\n"},
                 {HOST + "test/shift.test.mjs": "test\n"}]
        for files in first + list(steps[1:]):
            self.release = self.commit(files)
        git(self.repo, "branch", "-f", "source", "HEAD")
        git(self.repo, "switch", "source")
        git(self.repo, "branch", "-D", "grown")

    def stop(self, target, *files, **options):
        """Expect a stop for exactly these files. Return the message and the kept folder."""
        with self.assertRaises(NeedsPerson) as stopped:
            rehearse(self.repo, target, **options)
        self.assertEqual(sorted(stopped.exception.files), sorted(files))
        folder, = self.kept.iterdir()
        return str(stopped.exception), folder

    def correct(self, target, files, *others):
        """Correct the result on a branch and save it, as the README says. Return the target."""
        name = f"ext-upgrade-{len(git(self.repo, 'branch').splitlines())}"
        rehearse(self.repo, target, name)
        git(self.repo, "switch", name)
        self.commit(files, *others)
        git(self.repo, "switch", "source")
        rehearse(self.repo, target, result=name)
        self.release = self.commit({}, SAVED)
        return target

    def show(self, branch, path):
        return git(self.repo, "show", branch + ":" + path)

    def tearDown(self):
        self.assertEqual(list(self.kept.iterdir()), [])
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
        self.assertEqual(self.show(branch, PROJECT), (next_version + FORK).rstrip())
        self.assertEqual(git(self.repo, "rev-parse", branch + "~3"), target)
        self.assertEqual(rehearse(self.repo, target)["stages"], report["stages"])
        with self.assertRaisesRegex(RuntimeError, "already exists"):
            rehearse(self.repo, target, branch)

    def test_every_conflict_is_named_at_once_with_the_commits_of_both_sides(self):
        for project in (VERSION + BRAND.replace("app.", "next."), VERSION.replace("1.0", "variable") + BRAND):
            target = self.upstream({"yarn.lock": "collision\n", "editor": "upstream\n", "chat": "upstream\n",
                                    PROJECT: project})
            files = ["yarn.lock", "editor", "chat", PROJECT]
            message, folder = self.stop(target, *files, branch="ext-upgrade-stopped")
            self.assertRegex(message, "(?s)editor \\(1 conflict\\)\n    AFFiNE  .{7,} Fixture\n    fork    .{7,} Fixture")
            self.assertIn(f"--continue {folder}", message)
            self.assertEqual((folder / "editor").read_text(),
                             "<<<<<<< AFFiNE\nupstream\n||||||| before\noriginal\n=======\nhook\n>>>>>>> fork\n")
            with self.assertRaisesRegex(RuntimeError, "still have conflict markers"):
                go_on(self.repo, folder, (), None)
            shutil.rmtree(folder)
            self.assertIsNone(git(self.repo, "show-ref", "--verify", "--quiet",
                                  "refs/heads/ext-upgrade-stopped", check=False))
            self.assertEqual(sorted(rehearse(self.repo, target, look=True)["open"]), sorted(files))

    def test_a_decision_is_saved_and_used_by_every_later_run(self):
        words = "".join(f"line {number}\n" for number in range(40))
        self.grow({"long": words + "end\n", "other": words}, {"long": words + "fork\n"})
        target = self.upstream({"long": "new\n" + words + "upstream\n"})
        _, folder = self.stop(target, "long", branch="ext-upgrade-decided")
        joined = "new\n" + words + "upstream and fork\n"
        (folder / "long").write_text(joined)
        (folder / "other").write_text(words.replace("line 7\n", "adapted\n"))
        report = go_on(self.repo, folder, (), "Both are needed.")
        name = target[:10] + "/long.patch"
        saved = (self.repo / SAVED / name).read_text()
        self.assertTrue(saved.startswith("Both are needed.\n"))
        self.assertLess(len(saved.splitlines()), 25)
        # The decision travels with the result, and gives the same commit again.
        self.assertEqual(self.show(report["branch"], "long"), joined.rstrip())
        self.assertEqual(self.show(report["branch"], SAVED + name), saved.rstrip())
        self.assertEqual(rehearse(self.repo, target)["stages"], report["stages"])
        self.release = self.commit({"long": words.replace("line 20", "twenty") + "fork\n"})
        self.assertEqual(rehearse(self.repo, target)["saved"], {"long": target[:10], "other": target[:10]})

        # A later AFFiNE changes other lines. Only what is really new needs a person.
        later = self.upstream({"other": "top\n" + words}, target)
        self.assertEqual(rehearse(self.repo, later)["saved"], report["saved"])
        clash = self.upstream({"other": words.replace("line 7", "seven")}, later)
        message, folder = self.stop(clash, "other")
        self.assertIn("no longer fits. Write it in by hand", message)
        self.assertIn("      -line 7\n      +adapted\n", message)
        go_on(self.repo, folder, (), None)
        rehearse(self.repo, clash)
        self.assertEqual(rehearse(self.repo, later)["saved"], report["saved"])
        # An AFFiNE without these commits has no such conflicts.
        self.assertEqual(rehearse(self.repo, self.upstream({"new": "new\n"}))["saved"], {})

        # Once the fork stands on the new AFFiNE, the next move removes the old decisions.
        self.release = self.commit({}, SAVED)
        report = rehearse(self.repo, clash, "ext-upgrade-moved")
        git(self.repo, "branch", "-f", "saved", "source")
        git(self.repo, "switch", "-C", "source", "ext-upgrade-moved")
        moved = self.release = git(self.repo, "rev-parse", "HEAD")
        self.assertEqual(fork_series(self.repo, moved)[0], clash)
        self.assertEqual(rehearse(self.repo, None)["tree"], report["tree"])
        self.assertTrue(any(self.repo.glob(SAVED + "*")))
        report = rehearse(self.repo, self.upstream({"new": "new\n"}, clash), "ext-upgrade-next")
        self.assertEqual(git(self.repo, "ls-tree", "-r", report["branch"], "--", SAVED), "")

    def test_a_partly_known_conflict_leaves_only_the_new_part(self):
        gap = "".join(f"line {number}\n" for number in range(20))
        self.grow({"file": "a\n" + gap + "b\n"}, {"file": "a fork\n" + gap + "b fork\n"})
        target = self.upstream({"file": "a new\n" + gap + "b\n"})
        _, folder = self.stop(target, "file")
        (folder / "file").write_text("a both\n" + gap + "b fork\n")
        go_on(self.repo, folder, (), None)
        later = self.upstream({"file": "a new\n" + gap + "b new\n"}, target)
        message, folder = self.stop(later, "file")
        self.assertIn("fits only in part, and that part is done", message)
        self.assertNotIn("by hand", message)
        text = (folder / "file").read_text()
        self.assertTrue(text.startswith("a both\n" + gap + "<<<<<<< AFFiNE\nb new\n"))
        (folder / "file").write_text("a both\n" + gap + "b both\n")
        go_on(self.repo, folder, (), None)
        rehearse(self.repo, later)

    def test_a_missing_change_without_markers_is_shown(self):
        gap = "".join(f"line {number}\n" for number in range(20))
        self.grow({"file": "a\n" + gap + "b\n"}, {"file": "a fork\n" + gap + "b\n"})
        target = self.upstream({"file": "a new\n" + gap + "b\n"})
        _, folder = self.stop(target, "file")
        (folder / "file").write_text("a new\n" + gap + "b fork\n")
        go_on(self.repo, folder, (), None)
        later = self.upstream({"file": "a new\n" + gap + "c\n"}, target)
        message, folder = self.stop(later, "file")
        self.assertNotIn("<<<<<<<", (folder / "file").read_text())
        self.assertIn("      -b\n      +b fork\n", message)
        shutil.rmtree(folder)

    def test_an_older_decision_never_replaces_the_last_one(self):
        def text(one, two, last="line 19"):
            return one + "\n" + "".join(f"line {number}\n" for number in range(19)) + last + "\n" + two + "\n"

        self.grow({"file": text("one", "two")}, {"chat": "fork\n"})
        first = self.correct(self.upstream({"up": "1\n"}), {"file": text("one fixed", "two")})
        second = self.correct(self.upstream({"up": "2\n"}, first), {"file": text("one fixed", "two fixed")})
        third = self.upstream({"file": text("one", "two", "new")}, second)
        message, folder = self.stop(third, "file")
        self.assertIn("fits only in part, and that part is done", message)
        self.assertIn("      -two\n      +two fixed\n", message)
        self.assertEqual((folder / "file").read_text(), text("one fixed", "two", "new"))
        shutil.rmtree(folder)
        # What AFFiNE has by now is not missing.
        report = rehearse(self.repo, self.upstream({"file": text("one", "two fixed")}, second), "ext-upgrade-last")
        self.assertEqual(report["saved"], {"file": second[:10]})
        self.assertEqual(self.show("ext-upgrade-last", "file"), text("one fixed", "two fixed").rstrip())
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(rehearse(self.repo, first)["saved"], {"file": first[:10]})
            self.assertEqual(rehearse(self.repo, self.upstream({"x": "x\n"}), look=True)["open"], ["file"])
        self.assertIn("belongs to an AFFiNE that is not part of this one", out.getvalue())

    def test_a_decision_for_a_history_that_affine_rewrote_is_asked_again(self):
        self.correct(self.upstream({"up": "1\n"}), {"editor": "corrected\n"})
        rewritten = self.upstream({"up": "1\n", "other": "2\n"})
        message, folder = self.stop(rewritten, "editor")
        self.assertIn("fits, and is done. Is it still right?", message)
        go_on(self.repo, folder, (), None)
        # The answer takes the place of the old decision.
        self.release = self.commit({}, SAVED)
        self.assertEqual(rehearse(self.repo, rewritten)["saved"], {"editor": rewritten[:10]})

    def test_what_affine_did_to_a_file_is_always_said(self):
        words = "".join(f"line {number}\n" for number in range(20))
        names = ("deleted", "moved", "changed")
        self.grow({name: words.replace("line", name) for name in names},
                  {name: "fork\n" + words.replace("line", name) for name in names})
        first = self.correct(self.upstream({"up": "1\n"}),
                             {name: "fork\nfixed\n" + words.replace("line", name) for name in names})
        changed = self.upstream({"changed": words.replace("line", "changed") + "new\n"}, first)
        git(self.repo, "switch", "--detach", changed)
        git(self.repo, "rm", "-q", "deleted")
        git(self.repo, "mv", "moved", "renamed")
        git(self.repo, "commit", "-m", "Delete and move")
        target = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "switch", "source")
        message, folder = self.stop(target, "deleted", "moved")
        self.assertIn("deleted in AFFiNE and modified in fork", message)
        self.assertIn("AFFiNE moved it to renamed", message)
        fixed = "fork\nfixed\n" + words.replace("line", "moved")
        (folder / "renamed").write_text(fixed)
        with contextlib.redirect_stdout(io.StringIO()) as out:
            report = go_on(self.repo, folder, (), None, "ext-upgrade-said")
        self.assertIn("changed: AFFiNE has changed it since. Read it too", out.getvalue())
        self.assertRegex(out.getvalue(), "deleted: CONFLICT .*deleted in AFFiNE and modified in fork")
        self.assertEqual(report["saved"].keys(), {*names, "renamed"})
        self.assertEqual(self.show("ext-upgrade-said", "renamed"), fixed.rstrip())

    def test_a_decision_stays_in_the_function_it_was_made_in(self):
        def function(name, line):
            return f"fn {name} {{\n  a\n  b\n  c\n  {line}\n  d\n  e\n  f\n}}\n"

        self.grow({"file": function("ours", "LIMIT")}, {"chat": "fork\n"})
        first = self.correct(self.upstream({"up": "1\n"}), {"file": function("ours", "LIMIT * 2")})
        target = self.upstream({"file": function("ours", "BOUND") + function("other", "LIMIT")}, first)
        message, folder = self.stop(target, "file")
        self.assertIn("      -  LIMIT\n      +  LIMIT * 2\n", message)
        self.assertNotIn("* 2", (folder / "file").read_text())
        shutil.rmtree(folder)

    def test_a_result_only_counts_for_what_it_was_made_of(self):
        first = self.upstream({"up": "1\n"})
        second = self.upstream({"up": "2\n", "security": "fix\n"}, first)
        rehearse(self.repo, first, "ext-upgrade-first")
        git(self.repo, "switch", "ext-upgrade-first")
        self.commit({"editor": "corrected\n"})
        git(self.repo, "switch", "source")
        command = f"made for AFFiNE {first}.*\n  python3 .* {first} --result ext-upgrade-first"
        with self.assertRaisesRegex(RuntimeError, command):
            rehearse(self.repo, second, result="ext-upgrade-first")
        self.assertFalse((self.repo / SAVED).exists())
        # A saved decision is no change of the fork, but this is.
        self.release = self.commit({SAVED + "x": "\n", "chat": "later fix\n"})
        command = "would lose this:\n  chat\n(.*\n)+  git cherry-pick .{10}..ext-upgrade-first"
        with self.assertRaisesRegex(RuntimeError, command):
            rehearse(self.repo, first, result="ext-upgrade-first")
        with self.assertRaisesRegex(RuntimeError, "exactly one commit"):
            rehearse(self.repo, first, result=first)
        with self.assertRaisesRegex(RuntimeError, "Commit the corrections to the fork itself"):
            rehearse(self.repo, None, result="ext-upgrade-first")

    def test_only_what_git_knows_is_taken_from_the_folder(self):
        target = self.upstream({"editor": "upstream\n", ".gitignore": "ignored\n"})
        _, folder = self.stop(target, "editor")
        for name in ("editor", "editor.orig", "ignored", "run.sh"):
            (folder / name).write_text("new\n")
        (folder / "run.sh").chmod(0o755)
        (folder / "chat").chmod(0o755)
        with self.assertRaisesRegex(RuntimeError, "and delete the others:\neditor.orig\nignored\nrun.sh$"):
            go_on(self.repo, folder, (), None)
        (folder / "editor.orig").unlink()
        git(folder, "add", "-f", "run.sh", "ignored")
        report = go_on(self.repo, folder, (), None, "ext-upgrade-taken")
        self.assertEqual(report["saved"].keys(), {"editor", "run.sh", "ignored", "chat"})
        for name, mode in {"editor": "100644", "run.sh": "100755", "chat": "100755", "ignored": "100644"}.items():
            self.assertTrue(git(self.repo, "ls-tree", "ext-upgrade-taken", name).startswith(mode), name)

    def test_an_option_that_does_nothing_is_refused(self):
        for options in (["--look", "--branch", "ext-upgrade-a"], ["--drop", "a"], ["--note", "a"],
                        ["--look", "--result", "a"], ["--current-base", "--result", "a"], ["--continue", "a", "--look"],
                        ["--continue", "a", "--result", "a"], ["--continue", "a", "--allow-divergent"]):
            run = subprocess.run([sys.executable, "-B", TOOL, *options], capture_output=True, text=True)
            self.assertEqual((run.returncode, "has no meaning" in run.stderr), (2, True), options)

    def test_the_branch_can_be_named_later(self):
        target = self.upstream({"editor": "upstream\n"})
        _, folder = self.stop(target, "editor", branch="ext-upgrade-taken")
        (folder / "editor").write_text("both\n")
        git(self.repo, "branch", "ext-upgrade-taken")
        with self.assertRaisesRegex(RuntimeError, "already exists"):
            go_on(self.repo, folder, (), None)
        self.assertFalse((self.repo / SAVED).exists())
        self.assertEqual(go_on(self.repo, folder, (), None, "ext-upgrade-free")["branch"], "ext-upgrade-free")

    def test_files_that_one_side_deleted(self):
        self.grow({"taken": "a\n", "kept": "a\n", "edited": "a\n", "ours": "a\n"},
                  {"taken": "fork\n", "kept": "fork\n", "edited": "fork\n"})
        git(self.repo, "switch", "--detach", self.base)
        git(self.repo, "rm", "-q", "taken", "kept", "edited")
        git(self.repo, "commit", "-m", "Delete")
        target = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "switch", "source")
        message, folder = self.stop(target, "taken", "kept", "edited", branch="ext-upgrade-deleted")
        self.assertIn("taken deleted in AFFiNE and modified in fork", message)
        (folder / "taken").unlink()
        (folder / "edited").write_text("fork, moved\n")
        with self.assertRaisesRegex(RuntimeError, "(?s)would be lost.*--drop <file>:\n  taken$"):
            go_on(self.repo, folder, (), None)
        with self.assertRaisesRegex(RuntimeError, "still there: kept"):
            go_on(self.repo, folder, ("taken", "kept"), None)
        report = go_on(self.repo, folder, ("taken",), None)
        self.assertEqual(paths(self.repo, target, report["branch"]) & {"taken", "kept", "edited"}, {"kept", "edited"})
        self.assertEqual(self.show(report["branch"], "edited"), "fork, moved")
        rehearse(self.repo, target)

    def test_corrections_on_the_result_are_saved_too(self):
        target = self.upstream({"unrelated": "upstream\n"})
        rehearse(self.repo, target, "ext-upgrade-review")
        git(self.repo, "switch", "ext-upgrade-review")
        self.commit({"unrelated": "adapted\n", "added": "new\n"})
        git(self.repo, "switch", "source")
        report = rehearse(self.repo, target, "ext-upgrade-corrected", result="ext-upgrade-review")
        self.assertEqual(report["saved"], {"unrelated": target[:10], "added": target[:10]})
        self.assertEqual(self.show("ext-upgrade-corrected", "added"), "new")
        self.assertEqual(self.show("ext-upgrade-corrected", "unrelated"), "adapted")

    def test_parser_versions_never_share_a_number(self):
        upstream = "use a;\n\npub(super) const PARSER_VERSION: i32 = 3;\n\nfn b() {}\n"
        fork = upstream.replace("pub(super) const PARSER_VERSION: i32 = 3;\n", "// Ours\n" + NUMBERS)
        self.grow({PARSER: upstream}, {PARSER: fork, PLUGIN_REFS: "// refs\n"})
        # AFFiNE's new number, and here also its new visibility, needs no person.
        target = self.upstream({PARSER: upstream.replace("(super)", "(crate)").replace("= 3", "= 4")})
        report = rehearse(self.repo, target, "ext-upgrade-raised")
        self.assertEqual(self.show("ext-upgrade-raised", PARSER),
                         fork.replace("(super)", "(crate)").replace("= 3", "= 4").rstrip())
        self.assertEqual(report["saved"], {})
        beside = "<<<<<<< AFFiNE\nx;\nconst PARSER_VERSION: i32 = 9;\ny;\n||||||| before\n" \
                 "const PARSER_VERSION: i32 = 3;\n=======\n" + NUMBERS + ">>>>>>> fork\n"
        self.assertEqual(raise_parser_version(beside.encode()).decode(),
                         "x;\n" + NUMBERS.replace("= 3", "= 9").replace("pub(super) ", "") + "y;\n")

        moved = self.upstream({PARSER: "use a;\n", RUST + "other.rs": "const PARSER_VERSION: i32 = 4;\n"})
        _, folder = self.stop(moved, PARSER)
        (folder / PARSER).write_text(fork)
        with self.assertRaisesRegex(RuntimeError, "Cannot find AFFiNE's PARSER_VERSION"):
            go_on(self.repo, folder, (), None)
        shutil.rmtree(folder)
        # Both sides counting on by one is how they came to share number 4.
        for wrong in (upstream.replace("= 3", "= 4"), fork.replace("AFFINE_PARSER_VERSION: i32 = 3",
                                                                   "AFFINE_PARSER_VERSION: i32 = 2")):
            self.release = self.commit({PARSER: wrong})
            with self.assertRaisesRegex(RuntimeError, "can delete files of plugins"):
                rehearse(self.repo, None)

    def test_real_parser_version_holds_the_number_of_affine(self):
        root = Path(__file__).resolve().parents[4]
        check_parser_version(root, fork_base(root, "HEAD"), git(root, "rev-parse", "HEAD^{tree}"))

    def test_a_changed_limit_below_our_rust_code_needs_a_look(self):
        lock = '[[package]]\nname = "doc-loader"\nversion = "%s"\n'
        limits = "pub const MAX_BYTES: usize = 64;\npub(super) fn limits(root: bool) -> Limits {\n  if root {\n" \
                 "    1\n  }\n}\nconst MAX_UNUSED: usize = 1;\n"
        self.grow({RUST + "limits.rs": limits, RUST + "mod.rs": "use doc_loader::{A, MAX_REFS};\n",
                   "Cargo.lock": lock % "1.0"},
                  {RUST + "ours.rs": "use super::{\n  limits::limits,\n  MAX_BYTES,\n};\nfn a() { MAX_REFS }\n"})
        moved = self.upstream({RUST + "limits.rs": "const MAX_UNUSED: usize = 2;\n",
                               RUST + "new.rs": limits.replace("pub const", "const")})
        rehearse(self.repo, moved)
        target = self.upstream({RUST + "limits.rs": limits.replace("64", "32").replace("    1", "    2"),
                                "Cargo.lock": lock % "2.0"})
        message, folder = self.stop(target)
        for text in ("MAX_BYTES\n    -const MAX_BYTES: usize = 64;\n    +const MAX_BYTES: usize = 32;",
                     "limits\n       if root {\n    -    1\n    +    2",
                     "-MAX_REFS of the crate doc-loader 1.0\n    +MAX_REFS of the crate doc-loader 2.0"):
            self.assertIn(text, message)
        self.assertNotIn("MAX_UNUSED", message)
        go_on(self.repo, folder, (), None)
        rehearse(self.repo, target)
        self.assertIn("MAX_BYTES: usize = 32", (self.repo / SAVED / target[:10] / "reviewed.txt").read_text())
        again = self.upstream({RUST + "limits.rs": limits.replace("64", "16")}, target)
        message, folder = self.stop(again)
        self.assertIn("-const MAX_BYTES: usize = 32;\n    +const MAX_BYTES: usize = 16;", message)
        shutil.rmtree(folder)

    def test_a_result_does_not_sign_off_limits_unseen(self):
        limit = "const MAX_THINGS: usize = %d;\nconst MAX_OTHERS: usize = %d;\n"
        self.grow({RUST + "limits.rs": limit % (10, 10)}, {RUST + "ours.rs": "fn a() {}\n"})
        target = self.upstream({RUST + "limits.rs": limit % (5, 5)})
        rehearse(self.repo, target, "ext-upgrade-limits")
        git(self.repo, "switch", "ext-upgrade-limits")
        self.commit({RUST + "ours.rs": "fn a() { MAX_THINGS }\n"})
        git(self.repo, "switch", "source")
        with self.assertRaisesRegex(NeedsPerson, "(?s)-const MAX_THINGS: usize = 10;.*--continue"):
            rehearse(self.repo, target, result="ext-upgrade-limits")
        self.assertFalse((self.repo / SAVED).exists())
        folder, = self.kept.iterdir()
        go_on(self.repo, folder, (), None)
        rehearse(self.repo, target)
        # New code of ours uses a limit that nobody has looked at.
        self.release = self.commit({RUST + "new.rs": "fn b() { MAX_OTHERS }\n"}, SAVED)
        with self.assertRaises(NeedsPerson) as stopped:
            rehearse(self.repo, target)
        self.assertIn("-const MAX_OTHERS: usize = 10;", str(stopped.exception))
        self.assertNotIn("MAX_THINGS", str(stopped.exception))
        folder, = self.kept.iterdir()
        go_on(self.repo, folder, (), None)
        reviewed = (self.repo / SAVED / target[:10] / "reviewed.txt").read_text()
        self.assertRegex(reviewed, "(?s)MAX_THINGS: usize = 5.*MAX_OTHERS: usize = 5")

    def test_github_shows_the_files_to_everyone(self):
        with patch.dict("os.environ", GITHUB_ACTIONS="true"), contextlib.redirect_stdout(io.StringIO()) as out:
            annotate("2 files need a decision:\na\n100%")
        self.assertEqual(out.getvalue(),
                         "::error title=Moving to a new AFFiNE::2 files need a decision:%0Aa%0A100%25\n")

    def test_base_does_not_move_when_the_series_grows(self):
        for _ in range(3):
            report = rehearse(self.repo, None)
            self.assertEqual((report["base"], report["target"]), (self.base, self.base))
            self.assertEqual(report["tree"], git(self.repo, "rev-parse", "HEAD^{tree}"))
            self.assertEqual([stage["stage"] for stage in report["stages"]], ["host", "seams", "distribution"])
            count = int(git(self.repo, "rev-list", "--count", self.base + "..HEAD"))
            self.assertEqual(report["commits"], count)
            self.release = self.commit({"later": str(count), HOST + "src/later.ts": str(count)})

    def test_every_follow_up_reaches_the_candidate(self):
        target = self.upstream({"unrelated": "upstream\n"})
        branch = "ext-upgrade-complete"
        report = rehearse(self.repo, target, branch)
        self.assertEqual(report["base"], self.base)
        for path in (HOST + "package.json", HOST + "src/fix.ts", "chat", ".github/workflow", "unrelated"):
            self.assertIsNotNone(git(self.repo, "show", branch + ":" + path, check=False), path)
        # Each file is in one layer, and the result can be moved again.
        self.assertEqual([paths(self.repo, stage["commit"] + "^", stage["commit"]) for stage in report["stages"]], [
            {HOST + "package.json", HOST + "src/fix.ts", "yarn.lock"},
            {HOST + "test/seams.test.mjs", "editor", "chat"},
            {HOST + "test/shift.test.mjs", PROJECT, ".github/workflow"}])
        self.assertEqual(fork_series(self.repo, report["candidate"])[0], target)

    def test_a_fix_that_upstream_already_has_must_be_named(self):
        target = self.upstream({"chat": "fix\n"})
        message, folder = self.stop(target, "chat")
        self.assertIn("Our change to these files is gone", message)
        with self.assertRaisesRegex(RuntimeError, "--drop <file>:\n  chat$"):
            go_on(self.repo, folder, (), None)
        go_on(self.repo, folder, ("chat",), "AFFiNE fixed it too.")
        self.assertIn("Our change: dropped", (self.repo / SAVED / target[:10] / "chat.patch").read_text())
        rehearse(self.repo, target)

    def test_a_file_that_upstream_renamed_keeps_our_change(self):
        words = "".join(f"line {number}\n" for number in range(20))
        self.grow({"old": words}, {"old": words + "fork\n"})
        git(self.repo, "switch", "--detach", self.base)
        git(self.repo, "mv", "old", "new")
        git(self.repo, "commit", "-m", "Rename")
        target = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "switch", "source")
        rehearse(self.repo, target, "ext-upgrade-renamed")
        self.assertEqual(self.show("ext-upgrade-renamed", "new"), words + "fork")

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

        first = {"en": {"a": "a", "b": "b"}, "fr": {"a": "a"}, "fr-CA": {"b": "b"}}
        fork = {**first, "en": {**first["en"], "c": "c"}}
        self.grow(files(first, {"en": 100, "fr": 50, "fr-CA": 100}),
                  files(fork, {"en": 100, "fr": 34, "fr-CA": 67}))
        return self.upstream(files({**first, **edits.get("resources", {})}, edits["counts"])
                             | edits.get("files", {}))

    def test_generated_translation_counts_are_recalculated(self):
        target = self.translations({"resources": {"fr": {"a": "a", "b": "b"}},
                                    "counts": {"en": 100, "fr": 100, "fr-CA": 100}})
        branch = "ext-upgrade-counts"
        rehearse(self.repo, target, branch)
        self.assertEqual(json.loads(self.show(branch, COUNTS)),
                         {"en": 100, "fr": 67, "fr-CA": 67})

    def test_a_conflict_beside_the_counts_still_stops(self):
        target = self.translations({"resources": {"en": {"a": "a", "b": "changed"}},
                                    "counts": {"en": 100, "fr": 51, "fr-CA": 100}})
        _, folder = self.stop(target, RESOURCES + "en.json", branch="ext-upgrade-words")
        (folder / RESOURCES / "en.json").write_text(json.dumps({"a": "a", "b": "changed", "c": "c"}))
        go_on(self.repo, folder, (), None)
        self.assertEqual(json.loads(self.show("ext-upgrade-words", COUNTS)), {"en": 100, "fr": 34, "fr-CA": 67})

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
            report = finish(*args)
            git(self.repo, "branch", branch, self.base)
            return report

        with patch("upgrade.finish", reserve), self.assertRaisesRegex(RuntimeError, "exists"):
            rehearse(self.repo, self.base, branch)
        self.assertEqual(git(self.repo, "rev-parse", branch), self.base)

    def test_source_edit_during_replay_stops_branch_creation(self):
        def edit(*args):
            report = finish(*args)
            (self.repo / "editor").write_text("new work\n")
            return report

        before = git(self.repo, "show-ref")
        with patch("upgrade.finish", edit), self.assertRaisesRegex(RuntimeError, "Source changed"):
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
