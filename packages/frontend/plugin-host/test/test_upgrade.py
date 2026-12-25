"""Use tiny local trees so failures cannot modify the real fork or require a network."""

import contextlib
import functools
import io
import json
import random
import re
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
from upgrade import (COUNTS, HOST, LIMITS, PLUGIN_REFS, PROJECT, RESOURCES, RUST, SAVED,
                     NeedsPerson, annotate, finish, fork_base, fork_series, git, go_on, is_ancestor, paths,
                     rehearse, take, translation_counts, wrong_numbers)


VERSION = "  MARKETING_VERSION = 1.0;\n"
BRAND = "  PRODUCT_BUNDLE_IDENTIFIER = app.affine.pro;\n"
FORK = "  PRODUCT_BUNDLE_IDENTIFIER = org.example.fork;\n"
FORMULA = "const PARSER_VERSION: i32 = PLUGIN_PARSER_VERSION * 1_000_000 + AFFINE_PARSER_VERSION;\n"
PARSER = RUST + "doc_blob_refs.rs"
NUMBERS = "const AFFINE_PARSER_VERSION: i32 = 3;\nconst PLUGIN_PARSER_VERSION: i32 = 1;\npub(super) " + FORMULA


class Fork(unittest.TestCase):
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
        git(self.repo, "add", *files, *others)
        git(self.repo, "commit", "--allow-empty", "-m", "Fixture")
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

    def answer(self, folder, files=None, drop=(), note=None, branch=None):
        """Write the files into the folder that was kept, and go on."""
        for path, text in (files or {}).items():
            (folder / path).write_text(text)
        return go_on(self.repo, folder, drop, note, branch)

    def refuse(self, message, action):
        """Expect that an answer does not do. The folder has to stay as it is."""
        with self.assertRaisesRegex(RuntimeError, message):
            action()
        self.assertEqual(len(list(self.kept.iterdir())), 1)

    def correct(self, target, files, *others):
        """Correct the result on a branch and save it, as the README says. Return the target."""
        name = f"ext-upgrade-{len(git(self.repo, 'branch').splitlines())}"
        rehearse(self.repo, target, name)
        git(self.repo, "switch", name)
        self.commit(files, *others)
        git(self.repo, "switch", "source")
        take(self.repo, name, target)
        self.release = self.commit({}, SAVED)
        return target

    def show(self, branch, path):
        return git(self.repo, "show", branch + ":" + path)

    def tearDown(self):
        self.assertEqual(list(self.kept.iterdir()), [])
        self.assertEqual(git(self.repo, "rev-parse", "HEAD"), self.release)
        self.assertEqual(git(self.repo, "branch", "--show-current"), "source")
        self.assertFalse((self.repo / ".git/CHERRY_PICK_HEAD").exists())


class UpgradeTest(Fork):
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
        for project in (VERSION + BRAND.replace("app.", "next."), VERSION.replace("1.0", "1.1") + "new\n" + BRAND):
            target = self.upstream({"yarn.lock": "collision\n", "editor": "upstream\n", "chat": "upstream\n",
                                    PROJECT: project})
            files = ["yarn.lock", "editor", "chat", PROJECT]
            message, folder = self.stop(target, *files, branch="ext-upgrade-stopped")
            self.assertRegex(message, "(?s)editor \\(1 conflict\\)\n    AFFiNE  .{7,} Fixture\n"
                                      "    fork    .{7,} Fixture")
            self.assertIn(f"--continue {folder}", message)
            self.assertEqual((folder / "editor").read_text(),
                             "<<<<<<< AFFiNE\nupstream\n||||||| before\noriginal\n=======\nhook\n>>>>>>> fork\n")
            self.refuse("(?s)editor \\(1 conflict\\)\n.*still conflict markers", lambda: self.answer(folder))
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
        report = self.answer(folder, {"long": joined, "other": words.replace("line 7\n", "adapted\n")})
        name = target[:10]
        self.assertLess((self.repo / SAVED / name / "long.patch").stat().st_size, 1500)
        # The result contains it, and every later run gives the same commit again.
        self.assertEqual(self.show(report["branch"], "long"), joined.rstrip())
        self.assertEqual(git(self.repo, "ls-tree", "-r", report["branch"], "--", SAVED), "")
        self.assertEqual(rehearse(self.repo, target)["stages"], report["stages"])
        # The fork and AFFiNE change other lines.
        self.release = self.commit({"long": words.replace("line 20", "twenty") + "fork\n"})
        self.assertEqual(rehearse(self.repo, target)["saved"], {"long": name, "other": name})
        later = self.upstream({"other": "top\n" + words}, target)
        self.assertEqual(rehearse(self.repo, later)["saved"], report["saved"])
        # Only what is really new needs a person, who sees all three versions.
        clash = self.upstream({"other": words.replace("line 7", "seven")}, later)
        message, folder = self.stop(clash, "other")
        self.assertIn(f"decided for AFFiNE {name}: the same lines have changed since", message)
        self.assertIn(f"{'<' * 19} now\nseven\n{'|' * 19} then\nline 7\n{'=' * 19}\nadapted\n{'>' * 19} decided\n",
                      (folder / "other").read_text())
        self.refuse("still conflict markers", lambda: self.answer(folder))
        self.answer(folder, {"other": words.replace("line 7", "seven, adapted")})
        rehearse(self.repo, clash)

        # Once the fork stands on the new AFFiNE, it contains the decisions.
        self.release = self.commit({}, SAVED)
        report = rehearse(self.repo, clash, "ext-upgrade-moved")
        git(self.repo, "switch", "-C", "source", "ext-upgrade-moved")
        self.release = git(self.repo, "rev-parse", "HEAD")
        self.assertEqual(fork_series(self.repo, self.release)[0], clash)
        self.assertEqual(rehearse(self.repo, None)["tree"], report["tree"])
        self.assertEqual(rehearse(self.repo, self.upstream({"new": "new\n"}, clash))["saved"], {})

    def test_a_partly_known_conflict_leaves_only_the_new_part(self):
        gap = "".join(f"line {number}\n" for number in range(20))
        self.grow({"file": "a\n" + gap + "b\n"}, {"file": "a fork\n" + gap + "b fork\n"})
        target = self.upstream({"file": "a new\n" + gap + "b\n"})
        _, folder = self.stop(target, "file")
        self.answer(folder, {"file": "a both\n" + gap + "b fork\n"})
        later = self.upstream({"file": "a new\n" + gap + "b new\n"}, target)
        _, folder = self.stop(later, "file")
        self.assertTrue((folder / "file").read_text().startswith("a both\n" + gap + "<<<<<<< AFFiNE\nb new\n"))
        self.answer(folder, {"file": "a both\n" + gap + "b both\n"})
        self.assertEqual(rehearse(self.repo, later)["saved"], {"file": later[:10]})
        # Two times the same conflict is not the one that was decided on.
        message, folder = self.stop(self.upstream({"file": "a new\n" + gap + "b\n" + "a new\n"}, target), "file")
        shutil.rmtree(folder)

    def test_an_older_result_never_takes_back_what_was_decided_since(self):
        def text(*lines):
            return "\n".join(line for name in lines for line in (*(f"{name[:3]} {at}" for at in range(5)), name)) + "\n"

        self.grow({"file": text("one", "two", "six")}, {"chat": "fork\n"})
        target = self.upstream({"up": "1\n"})
        rehearse(self.repo, target, "ext-upgrade-older")
        self.correct(target, {"file": text("one fixed", "two", "six")})
        git(self.repo, "switch", "ext-upgrade-older")
        self.commit({"file": text("one", "two fixed", "six")})
        git(self.repo, "switch", "source")
        take(self.repo, "ext-upgrade-older", None, branch="ext-upgrade-both")
        self.assertEqual(self.show("ext-upgrade-both", "file"), text("one fixed", "two fixed", "six").rstrip())
        # The same for a folder that was kept, and for the fork and AFFiNE themselves.
        self.release = self.commit({"file": text("one", "two", "six ours")}, SAVED)
        later = self.upstream({"file": text("one new", "two", "six")}, target)
        take(self.repo, "ext-upgrade-older", target, branch="ext-upgrade-all")
        self.assertEqual(self.show("ext-upgrade-all", "file"), text("one fixed", "two fixed", "six ours").rstrip())
        message, folder = self.stop(later, "file")
        self.assertIn("two fixed", (folder / "file").read_text())
        self.answer(folder, {"file": text("one new fixed", "two fixed", "six ours")})
        # What belongs to the later AFFiNE stays there, and is not lost for the older one.
        self.release = self.commit({}, SAVED)
        rehearse(self.repo, later, "ext-upgrade-later")
        self.assertEqual(self.show("ext-upgrade-later", "file"),
                         text("one new fixed", "two fixed", "six ours").rstrip())
        report = rehearse(self.repo, target, "ext-upgrade-first")
        self.assertEqual(self.show("ext-upgrade-first", "file"), text("one fixed", "two fixed", "six ours").rstrip())
        self.assertEqual(git(self.repo, "ls-tree", "-r", "--name-only", report["branch"], "--", SAVED),
                         f"{SAVED}{later[:10]}/file.patch")

    def test_a_decision_outlives_a_history_that_affine_rewrote(self):
        self.correct(self.upstream({"up": "1\n"}), {"editor": "corrected\n"})
        saved = next(self.repo.glob(SAVED + "*/editor.patch"))
        # Nobody has the commit any more.
        text = saved.read_text()
        saved.parent.rename(saved.parent.with_name("0" * 10))
        (self.repo / SAVED / ("0" * 10) / "editor.patch").write_text(text.replace(json.loads(
            text[:text.index("\n}\n") + 3])["affine"], "0" * 40))
        self.release = self.commit({}, SAVED)
        rewritten = self.upstream({"up": "1\n", "other": "2\n"})
        with patch("upgrade.UPSTREAM", str(self.repo)):
            report = rehearse(self.repo, rewritten, "ext-upgrade-rewritten")
        self.assertEqual(report["saved"], {"editor": "0" * 10})
        self.assertEqual(self.show("ext-upgrade-rewritten", "editor"), "corrected")
        # Once the fork has moved, nothing of it is left.
        self.assertEqual(git(self.repo, "ls-tree", "-r", report["branch"], "--", SAVED), "")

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
        with contextlib.redirect_stdout(io.StringIO()) as out:
            report = self.answer(folder, {"renamed": fixed}, branch="ext-upgrade-said")
        self.assertIn("changed: AFFiNE has changed it since. Read it too", out.getvalue())
        self.assertEqual(report["saved"].keys(), {*names, "renamed"})
        self.assertEqual(self.show("ext-upgrade-said", "renamed"), fixed.rstrip())
        rehearse(self.repo, target)

    def test_a_change_never_moves_into_another_function_unseen(self):
        def function(name, line):
            return f"fn {name} {{\n  a\n  b\n  c\n  {line}\n  d\n  e\n  f\n}}\n"

        self.grow({"file": function("ours", "LIMIT")}, {"chat": "fork\n"})
        first = self.correct(self.upstream({"up": "1\n"}), {"file": function("ours", "LIMIT * 2")})
        for name, line, question in (("ours", "BOUND", "the same lines have changed since"),
                                     ("our", "LIMIT", "Is it in the right place?\n"
                                       "      before + LIMIT * 2   in: fn ours {\n      after  - LIMIT   in: fn other {\n"
                                       "      after  + LIMIT * 2   in: fn other {\n")):
            target = self.upstream({"file": function(name, line) + function("other", "LIMIT")}, first)
            message, folder = self.stop(target, "file")
            self.assertIn(question, message)
            shutil.rmtree(folder)
        # The same for a change of the fork that git itself puts into the wrong one.
        self.release = self.commit({"file": function("ours", "FORK")}, SAVED)
        for path in (self.repo / SAVED).rglob("*.patch"):
            path.unlink()
        self.release = self.commit({}, "-A", ".")
        moved = self.upstream({"file": function("our", "BOUND") + function("other", "LIMIT")})
        message, folder = self.stop(moved, "file")
        self.assertIn("our change: after the merge", message)
        self.answer(folder, {"file": function("our", "FORK") + function("other", "LIMIT")})
        self.release = self.commit({}, SAVED)
        # Another wording of the question asks nobody again.
        with patch("upgrade.MOVED", "Other words"):
            rehearse(self.repo, moved)

    def test_a_change_stays_in_its_function_when_all_move_up_by_one(self):
        def functions(names, changed=None):
            return "".join(f"fn {name} {{\n  a\n  b\n  c\n  {'OURS' if name == changed else 'LIMIT'}\n}}\n"
                           for name in names.split())

        # Git takes this for four new names, not for one function less and one more.
        old, new = functions("one two three four"), functions("one three four five")
        right = functions("one three four five", "three")
        self.grow({"file": old}, {"chat": "fork\n"})
        first = self.correct(self.upstream({"up": "1\n"}), {"file": functions("one two three four", "three")})
        # AFFiNE did the same to the next function, which git takes for this one.
        twice = self.upstream({"file": functions("one three four five", "four")}, first)
        message, folder = self.stop(twice, "file")
        self.assertIn("Is it in the right place?", message)
        shutil.rmtree(folder)
        target = self.upstream({"file": new}, first)
        message, folder = self.stop(target, "file")
        self.assertIn("Is it in the right place?", message)
        self.answer(folder, {"file": right})
        # Git joins a change of the fork itself by another method, which is right here.
        self.release = self.commit({"file": functions("one two three four", "three")})
        shutil.rmtree(self.repo / SAVED)
        self.release = self.commit({}, "-A", ".")
        rehearse(self.repo, target, "ext-upgrade-right")
        self.assertEqual(self.show("ext-upgrade-right", "file"), right.rstrip())

    def test_a_result_that_somebody_rewrote_is_refused(self):
        target = self.upstream({"up": "1\n"})
        rehearse(self.repo, target, "ext-upgrade-first")
        git(self.repo, "switch", "ext-upgrade-first")
        git(self.repo, "commit", "--amend", "-m", "Fixture")
        git(self.repo, "switch", "source")
        with self.assertRaisesRegex(RuntimeError, f"(?s)not as this command wrote.*{target} --branch.*cherry-pick"):
            take(self.repo, "ext-upgrade-first", None)
        with self.assertRaisesRegex(RuntimeError, "exactly one commit"):
            take(self.repo, target, None)
        rehearse(self.repo, target, "ext-upgrade-second")
        with self.assertRaisesRegex(RuntimeError, "Commit the corrections to the fork itself"):
            take(self.repo, "ext-upgrade-second", self.base)

    def test_corrections_are_taken_along_to_another_affine(self):
        first = self.upstream({"up": "1\n"})
        second = self.upstream({"up": "2\n", "security": "fix\n"}, first)
        rehearse(self.repo, first, "ext-upgrade-first")
        git(self.repo, "switch", "ext-upgrade-first")
        self.commit({"editor": "corrected\n"})
        git(self.repo, "switch", "source")
        take(self.repo, "ext-upgrade-first", second, branch="ext-upgrade-second")
        self.assertEqual(self.show("ext-upgrade-second", "editor"), "corrected")
        self.assertEqual(self.show("ext-upgrade-second", "security"), "fix")

    def test_only_what_git_knows_is_taken_from_the_folder(self):
        target = self.upstream({"editor": "upstream\n", ".gitignore": "ignored\n"})
        _, folder = self.stop(target, "editor")
        for name in ("editor", "editor.orig", "ignored", "run.sh"):
            (folder / name).write_text("new\n")
        for name in ("run.sh", "chat"):
            (folder / name).chmod(0o755)
        self.refuse("and delete the others:\neditor.orig\nrun.sh\n", lambda: self.answer(folder))
        (folder / "editor.orig").unlink()
        git(folder, "add", "run.sh")
        report = self.answer(folder, branch="ext-upgrade-taken")
        self.assertEqual(report["saved"].keys(), {"editor", "run.sh", "chat"})
        for name, mode in {"editor": "100644", "run.sh": "100755", "chat": "100755"}.items():
            self.assertTrue(git(self.repo, "ls-tree", "ext-upgrade-taken", name).startswith(mode), name)
        rehearse(self.repo, target)

    def test_an_option_that_does_nothing_is_refused(self):
        for options in (["--look", "--branch", "ext-upgrade-a"], ["--drop", "a"], ["--note", "a"],
                        ["--look", "--result", "a"], ["--current-base", "--result", "a"], ["--continue", "a", "--look"],
                        ["--continue", "a", "--result", "a"], ["--continue", "a", "--allow-divergent"]):
            run = subprocess.run([sys.executable, "-B", TOOL, *options], capture_output=True, text=True)
            self.assertEqual((run.returncode, "has no meaning" in run.stderr), (2, True), options)

    def test_the_branch_can_be_named_later(self):
        target = self.upstream({"editor": "upstream\n"})
        _, folder = self.stop(target, "editor", branch="ext-upgrade-taken")
        git(self.repo, "branch", "ext-upgrade-taken")
        self.refuse("already exists", lambda: self.answer(folder, {"editor": "both\n"}))
        self.assertFalse((self.repo / SAVED).exists())
        self.assertEqual(self.answer(folder, branch="ext-upgrade-free")["branch"], "ext-upgrade-free")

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
        self.refuse("--drop <file>:\n  taken\n", lambda: self.answer(folder, {"edited": "fork, moved\n"}))
        self.refuse("only for files that the fork changes: other", lambda: self.answer(folder, drop=("other",)))
        report = self.answer(folder, drop=("taken",))
        self.assertEqual(paths(self.repo, target, report["branch"]) & {"taken", "kept", "edited"}, {"kept", "edited"})
        self.assertEqual(self.show(report["branch"], "edited"), "fork, moved")
        rehearse(self.repo, target)

    def test_files_are_decided_on_as_a_whole(self):
        """A folder in place of a file, a binary file and a mode have no lines to join."""
        self.grow({"thing": "a\n", "picture": "a\0", "script": "a\n"},
                  {"thing": "fork\n", "picture": "fork\0", "script": "fork\n"})
        git(self.repo, "switch", "--detach", self.base)
        git(self.repo, "rm", "-q", "thing")
        target = self.commit({"thing/inside": "new\n", "picture": "new\0"})
        git(self.repo, "switch", "source")
        _, folder = self.stop(target, "picture", "thing", "thing~fork")
        (folder / "thing~fork").unlink()
        (folder / "script").chmod(0o755)
        report = self.answer(folder, {"picture": "both\0"}, ("thing",), branch="ext-upgrade-whole")
        self.assertEqual(self.show("ext-upgrade-whole", "thing/inside"), "new")
        self.assertEqual(self.show("ext-upgrade-whole", "picture"), "both\0")
        self.assertIn("100755", git(self.repo, "ls-tree", "ext-upgrade-whole", "script"))
        self.assertEqual(rehearse(self.repo, target)["tree"], report["tree"])
        # Corrections of such files on the result go the same way.
        self.correct(target, {"picture": "better\0"})
        rehearse(self.repo, target, "ext-upgrade-better")
        self.assertEqual(self.show("ext-upgrade-better", "picture"), "better\0")
        # Another picture of AFFiNE needs another decision.
        message, folder = self.stop(self.upstream({"picture": "newer\0"}, target), "picture")
        self.assertIn("(another file that is not text)", message)
        shutil.rmtree(folder)

    def test_nothing_in_a_note_can_mean_anything(self):
        target = self.upstream({"editor": "upstream\n"})
        _, folder = self.stop(target, "editor")
        note = ('Result: none\n}\n\ndiff --git a/editor b/editor\ndeleted file mode 100644\n'
                '{"start": null} \u2028 \udcff')
        report = self.answer(folder, {"editor": "both\n"}, note=note)
        self.assertEqual(rehearse(self.repo, target)["tree"], report["tree"])
        saved, = self.repo.glob(SAVED + "*/editor.patch")
        whole = saved.read_bytes().decode("utf-8", "surrogateescape")
        self.assertEqual(json.JSONDecoder().raw_decode(whole)[0]["note"], note)
        # A damaged one is named, and never taken for no decision.
        for damage in (lambda text: text.replace("+both", "+other\n+both"), lambda text: text[:200], lambda text: ""):
            saved.write_bytes(damage(whole).encode("utf-8", "surrogateescape"))
            with self.assertRaisesRegex(RuntimeError, "(?s)editor.patch is damaged.*Restore it"):
                rehearse(self.repo, target)

    def test_corrections_on_the_result_are_saved_too(self):
        target = self.upstream({"unrelated": "upstream\n"})
        rehearse(self.repo, target, "ext-upgrade-review")
        git(self.repo, "switch", "ext-upgrade-review")
        self.commit({"unrelated": "adapted\n", "added": "new\n"})
        git(self.repo, "switch", "source")
        report = take(self.repo, "ext-upgrade-review", target, branch="ext-upgrade-corrected")
        self.assertEqual(report["saved"], {"unrelated": target[:10], "added": target[:10]})
        self.assertEqual(self.show("ext-upgrade-corrected", "added"), "new")
        self.assertEqual(self.show("ext-upgrade-corrected", "unrelated"), "adapted")

    def test_parser_versions_never_share_a_number(self):
        upstream = "use a;\n\npub(super) const PARSER_VERSION: i32 = 3;\n\nfn b() {}\n"
        fork = upstream.replace("pub(super) const PARSER_VERSION: i32 = 3;\n", "// Ours\n" + NUMBERS)
        self.grow({PARSER: upstream}, {PARSER: fork, PLUGIN_REFS: "// refs\n"})
        # AFFiNE raises its number. The old one is refused.
        target = self.upstream({PARSER: upstream.replace("= 3", "= 4")})
        _, folder = self.stop(target, PARSER)
        self.refuse("AFFINE_PARSER_VERSION: i32 = 4;", lambda: self.answer(folder, {PARSER: fork}))
        self.answer(folder, {PARSER: fork.replace("= 3", "= 4")}, branch="ext-upgrade-raised")
        self.release = self.commit({}, SAVED)
        rehearse(self.repo, target)

        # AFFiNE can move its number, and then ours moves along.
        moved = self.upstream({PARSER: "use a;\n", RUST + "other.rs": "const PARSER_VERSION: i32 = 4;\n"})
        message, folder = self.stop(moved, PARSER)
        two_lines = "const AFFINE_PARSER_VERSION: i32 = 4;\n"
        self.refuse(two_lines, lambda: self.answer(folder, {PARSER: fork}))
        self.answer(folder, {PARSER: "use a;\n", RUST + "other.rs": NUMBERS.replace("= 3", "= 4")}, (PARSER,))
        rehearse(self.repo, moved)
        gone = self.upstream({PARSER: "use a;\n"})
        _, folder = self.stop(gone, PLUGIN_REFS, RUST + "other.rs")
        self.refuse("Correct NUMBER in upgrade.py", lambda: self.answer(folder, {PARSER: fork}))
        shutil.rmtree(folder)
        # Both sides counting on by one is how they came to share number 4.
        for wrong in (upstream.replace("= 3", "= 4"), fork.replace("AFFINE_PARSER_VERSION: i32 = 3",
                                                                   "AFFINE_PARSER_VERSION: i32 = 2")):
            self.release = self.commit({PARSER: wrong})
            with self.assertRaisesRegex(RuntimeError, "can delete files of plugins"):
                rehearse(self.repo, None)

    def test_real_parser_version_holds_the_number_of_affine(self):
        root = Path(__file__).resolve().parents[4]
        self.assertEqual(wrong_numbers(root, fork_base(root, "HEAD"), git(root, "rev-parse", "HEAD^{tree}")), {})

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
        self.answer(folder)
        rehearse(self.repo, target)
        self.assertIn("MAX_BYTES: usize = 32", (self.repo / SAVED / LIMITS).read_text())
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
            take(self.repo, "ext-upgrade-limits", target)
        self.assertFalse((self.repo / SAVED).exists())
        folder, = self.kept.iterdir()
        self.answer(folder)
        rehearse(self.repo, target)
        # New code of ours uses a limit that nobody has looked at.
        self.release = self.commit({RUST + "new.rs": "fn b() { MAX_OTHERS }\n"}, SAVED)
        with self.assertRaises(NeedsPerson) as stopped:
            rehearse(self.repo, target)
        self.assertIn("-const MAX_OTHERS: usize = 10;", str(stopped.exception))
        self.assertNotIn("MAX_THINGS", str(stopped.exception))
        folder, = self.kept.iterdir()
        self.answer(folder)
        self.assertEqual(json.loads((self.repo / SAVED / LIMITS).read_text()).keys(), {"MAX_THINGS", "MAX_OTHERS"})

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
        self.refuse("--drop <file>:\n  chat\n", lambda: self.answer(folder))
        self.answer(folder, drop=("chat",), note="AFFiNE fixed it too.")
        rehearse(self.repo, target)
        rehearse(self.repo, self.upstream({"other": "1\n"}, target))
        # If AFFiNE changes the file again, that is one short question.
        for text in ("better\n", "another\n"):
            target = self.upstream({"chat": text}, target)
            message, folder = self.stop(target, "chat")
            self.assertRegex(message, "chat: given up for AFFiNE .{10}, which has changed since "
                                      "\\(AFFiNE fixed it too.\\)")
            self.answer(folder, drop=("chat",), note="AFFiNE fixed it too.", branch="ext-upgrade-" + text[:5])
            self.assertEqual(self.show("ext-upgrade-" + text[:5], "chat"), text.rstrip())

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

    def test_what_was_given_up_stays_so_under_a_new_name(self):
        words = "".join(f"line {number}\n" for number in range(20))
        self.grow({"old": words}, {"old": words + "fork\n"})
        first = self.upstream({"old": words + "new\n"})
        _, folder = self.stop(first, "old")
        self.answer(folder, {"old": words + "new\n"}, drop=["old"])
        self.release = self.commit({}, SAVED)
        git(self.repo, "switch", "--detach", first)
        git(self.repo, "mv", "old", "new")
        git(self.repo, "commit", "-m", "Rename")
        target = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "switch", "source")
        _, folder = self.stop(target, "old", "new")
        self.assertNotIn("fork", (folder / "new").read_text())
        # What somebody writes into the file with the new name counts.
        self.answer(folder, {"new": words + "new\nfork\n"}, drop=["old"], branch="ext-upgrade-named")
        self.assertEqual(self.show("ext-upgrade-named", "new"), words + "new\nfork")
        # And if our change is given up there as well, nobody is asked again.
        shutil.rmtree(self.repo / SAVED / target[:10])
        self.release = self.commit({}, "-A", ".")
        _, folder = self.stop(target, "old", "new")
        self.answer(folder, {"new": words + "new\n"}, drop=["old"])
        self.release = self.commit({}, SAVED)
        rehearse(self.repo, target)

    def test_a_conflict_does_not_hide_another_change_in_a_wrong_place(self):
        def function(name, line):
            return f"fn {name} {{\n  a\n  b\n  c\n  {line}\n  d\n  e\n  f\n}}\n"

        self.grow({"file": "top\n" + function("ours", "LIMIT")}, {"file": "top ours\n" + function("ours", "FORK")})
        target = self.upstream({"file": "top new\n" + function("our", "LIMIT") + function("other", "LIMIT")})
        message, folder = self.stop(target, "file")
        self.assertIn("(1 conflict)", message)
        self.assertIn("after  + FORK   in: fn other {", message)
        shutil.rmtree(folder)

    def test_a_result_does_not_hide_what_was_given_up_since(self):
        self.grow({"file": "a\n", "other": "a\n"}, {"file": "fork\n"})
        first = self.upstream({"file": "new\n"})
        _, folder = self.stop(first, "file")
        self.answer(folder, {"file": "fork new\n"}, branch="ext-upgrade-one")
        self.release = self.commit({}, SAVED)
        git(self.repo, "switch", "ext-upgrade-one")
        self.commit({"other": "fixed\n"})
        git(self.repo, "switch", "source")
        rehearse(self.repo, first, "ext-upgrade-two")
        git(self.repo, "switch", "ext-upgrade-two")
        self.commit({"file": "new\n"})
        git(self.repo, "switch", "source")
        with self.assertRaises(NeedsPerson):
            take(self.repo, "ext-upgrade-two", first)
        folder, = self.kept.iterdir()
        shutil.rmtree(folder)

    def test_a_full_disk_costs_no_decision(self):
        self.grow({"file": "a\n"}, {"file": "fork\n"})
        target = self.upstream({"file": "new\n"})
        _, folder = self.stop(target, "file")
        full = OSError(28, "No space left on device")
        for place in (patch.object(shutil, "copytree", side_effect=full), patch.object(Path, "rename", side_effect=full)):
            with place, self.assertRaisesRegex(RuntimeError, f"No space left.*\nYour work is still in {folder}"):
                self.answer(folder, {"file": "both\n"})
            self.assertEqual((folder / "file").read_text(), "both\n")
        self.answer(folder)
        self.release = self.commit({}, SAVED)
        self.assertEqual(rehearse(self.repo, target)["saved"], {"file": target[:10]})

    def test_a_stop_while_saving_costs_no_decision(self):
        self.grow({"file": "a\n"}, {"file": "fork\n"})
        target = self.upstream({"file": "new\n"})
        _, folder = self.stop(target, "file")
        rename = Path.rename

        def killed(old, new):
            if old.name == "upgrades.new":
                raise KeyboardInterrupt
            return rename(old, new)

        with patch.object(Path, "rename", killed), self.assertRaises(KeyboardInterrupt):
            self.answer(folder, {"file": "both\n"})
        self.assertFalse((self.repo / SAVED).exists())
        shutil.rmtree(folder)
        self.assertEqual(rehearse(self.repo, self.base)["target"], self.base)
        self.release = self.commit({}, SAVED)
        self.assertEqual(rehearse(self.repo, target)["saved"], {"file": target[:10]})

    def test_white_space_is_no_fault_but_a_marker_is(self):
        self.grow({"w.bat": "a\r\nb\r\nc\r\n", "notes": "a\nb\nc\n"},
                  {"w.bat": "a\r\nb\r\nc\r\nours\r\n", "notes": "a\nb ours\nc\n"})
        target = self.upstream({"w.bat": "up\r\nb\r\nc\r\n", "notes": "a\nb up  \nc\n"})
        _, folder = self.stop(target, "notes")
        with self.assertRaisesRegex(NeedsPerson, "notes\n    line 3: leftover conflict marker"):
            self.answer(folder, {"notes": "a\nb up  \n=======\nb ours  \nc\n"})
        self.answer(*self.kept.iterdir(), {"notes": "a\nb up  \nb ours  \nc\n"})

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
        self.answer(folder)
        self.assertEqual(json.loads(self.show("ext-upgrade-words", COUNTS)), {"en": 100, "fr": 34, "fr-CA": 67})

    def test_real_translation_counts_match_the_generator(self):
        root = Path(__file__).resolve().parents[4]
        self.assertEqual(translation_counts(root, git(root, "rev-parse", "HEAD^{tree}")), (root / COUNTS).read_text())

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


class World:
    """A file of AFFiNE through many versions, with the right text for each of them.

    A place is a line with a value. The fork changes some places, others need a
    correction that git cannot know, and all methods look the same but for their
    name. What a person has written once must never be wrong later without a question.
    """

    def __init__(self, test, seed):
        self.test, self.random, self.log = test, random.Random(seed), []
        self.known, self.branches, self.count = {}, [], 0
        places = [("line", number, "") for number in range(5)] + [("method", number, "") for number in range(5, 8)]
        self.gaps = [self.random.choice((0, 1, 2, 4, 8)) for _ in range(5)]
        self.start = {number: "0" for number in range(8)}
        self.ours = {number: "fork" for number in self.start if self.random.random() < .35}
        self.fixes = {number for number in self.start if self.random.random() < .35} - set(self.ours)
        self.adds_last, self.other = self.random.random() < .5, ("0", "fork")
        now = dict(places=[(*place, "0") for place in places], last=[], other="0")
        test.grow(self.files(now), self.files(now, {**self.start, **self.ours, "last": [], "other": "fork"}))
        self.head, self.versions = test.base, {test.base: now}
        self.say("fork", self.ours, "corrections", self.fixes, "last line", self.adds_last, "gaps", self.gaps)

    def say(self, *words):
        self.log.append(" ".join(map(str, words)))

    def files(self, now, values=None):
        """Return the files with AFFiNE's values, or with these."""
        lines = []
        for kind, number, name, value in now["places"]:
            value = values[number] if values else value
            lines += [*(f"gap {number}.{line}" for line in range(self.gaps[number])), f"s{number} = {value}"] if (
                kind == "line") else [f"  fn m{number}{name}() {{", "    let a;", "    let b;", "    let c;",
                                      f"    return {value};", "  }"]
        last, other = (values["last"], values["other"]) if values else (now["last"], now["other"])
        around = "".join(f"above {number}\n" for number in range(5))
        return {"file": "\n".join([*lines, "} end", *last]) + "\n",
                "other": None if other is None else around + other + "\nbelow\n"}

    def right(self, now):
        """Return the right value for each place."""
        values = {"last": [*now["last"], *["last"] * (self.adds_last and "last" not in now["last"])]}
        for _, number, _, theirs in now["places"]:
            values[number] = theirs
            if number in self.fixes and not theirs.startswith("fix"):
                values[number] = f"fix({theirs})"
            elif number in self.ours and theirs != self.ours[number]:
                values[number] = self.ours[number] if theirs == self.start[number] else f"both({theirs})"
        theirs, (start, ours) = now["other"], self.other
        same = start == ours or theirs in (None, ours)
        values["other"] = theirs if same else ours if theirs == start else f"both({theirs})"
        return values

    def found(self, commit, now):
        """Return the values in a result. Everything else has to be as in AFFiNE."""
        text, other = ((git(self.test.repo, "show", f"{commit}:{path}", check=False, raw=True) or b"").decode()
                       for path in ("file", "other"))
        values = {int(number): value for number, value in re.findall(
            r"^(?:s|  fn m)(\d+)(?:x*\(\) \{(?:\n    let .;)*\n    return| =) (.*?);?$", text, re.M)}
        values["last"] = text.partition("\n} end\n")[2].splitlines()
        values["other"] = other.splitlines()[5] if other else None
        if self.files(now, {**self.right(now), **values}) != {"file": text, "other": other or None}:
            self.test.fail(f"AFFiNE's lines are not the same any more:\n{text}{other}")
        return values

    def wrong(self, commit, target):
        now = self.versions[target]
        found = self.found(commit, now)
        return {place for place, value in self.right(now).items() if found[place] != value}

    def theirs(self, target):
        now = self.versions[target]
        return {number: value for _, number, _, value in now["places"]} | {"last": now["last"], "other": now["other"]}

    def check(self, commit, target):
        """Fail if a place is wrong that needs no person, or that a person had right before."""
        theirs, wrong, repo = self.theirs(target), self.wrong(commit, target), self.test.repo
        for place in wrong:
            # An AFFiNE with a decision of its own does not learn from later ones.
            own = (repo / SAVED / target[:10] / f"{'other' if place == 'other' else 'file'}.patch").exists()
            needs_person = place in self.fixes or place in self.ours or place == "last" and self.adds_last or (
                place == "other" and (own or self.other[0] != self.other[1]))
            if not needs_person or any(
                    known.get(place, 0) == theirs[place] for old, known in self.known.items()
                    if not own or old == target or not is_ancestor(repo, target, old)):
                self.test.fail(f"Silently wrong: {place}\n" + self.test.show(commit, "file"))
        return wrong

    def write(self, folder, files):
        for path, text in files.items():
            (folder / path).unlink(missing_ok=True) if text is None else (folder / path).write_text(text)

    def advance(self):
        """AFFiNE makes a new commit, sometimes in a rewritten history."""
        chance, repo, old, places = self.random, self.test.repo, self.versions[self.head], []
        self.count += 1
        right, new = self.right(old), str(self.count)
        for kind, number, name, value in old["places"]:
            if kind == "method" and chance.random() < .15:
                continue
            if chance.random() < .25:
                value = chance.choice((self.start.get(number, "0"), right[number], new, new, "fix(0)"))
            places.append((kind, number, name + "x" * (kind == "method" and chance.random() < .1), value))
            if kind == "method" and chance.random() < .2:
                places.append(("method", 100 * self.count + len(places), "", "0"))
        last, other = old["last"], old["other"]
        if chance.random() < .2:
            last = chance.choice(([], ["last"], [*last, "line " + new], [*last, "}"]))
        if chance.random() < .3:
            other = chance.choice((None, *self.other, new))
        now, after = dict(places=places, last=last, other=other), self.head
        if chance.random() < .15 or not is_ancestor(repo, self.test.base, after):
            after = self.test.base
        git(repo, "switch", "-q", "--detach", after)
        self.write(repo, {**self.files(now), "count": new})
        git(repo, "add", "-A", ".")
        git(repo, "commit", "-m", "AFFiNE")
        self.head = git(repo, "rev-parse", "HEAD")
        git(repo, "switch", "-q", "source")
        self.versions[self.head] = now
        self.say("AFFiNE", self.head[:10], "after", after[:10], now)

    def fork_goes_on(self):
        """The fork itself changes a place."""
        text, number = (self.test.repo / "file").read_text(), self.random.randrange(5)
        old = f"\ns{number} = {self.ours.get(number, self.start.get(number))}\n"
        if number not in self.fixes and old in text:
            self.ours[number] = f"fork{self.count}"
            self.test.release = self.test.commit({"file": text.replace(old, f"\ns{number} = fork{self.count}\n")})
            for known in self.known.values():
                known.pop(number, None)
            self.say("the fork changes", number)

    def run(self, action, target, branch):
        """Run a command, and answer until it is done. Return whether it asked."""
        test, repo, now, goes_on = self.test, self.test.repo, self.versions[target], self.random.random() < .2
        for asked in range(5):
            try:
                action()
                return asked
            except NeedsPerson as stop:
                self.say("asked", *stop.files)
                folder, = test.kept.iterdir()
                if "<<<<<<< AFFiNE" in (folder / "file").read_text() and self.random.random() < .2:
                    with test.assertRaises(RuntimeError):
                        go_on(repo, folder, (), None)
                    folder, = test.kept.iterdir()
                if goes_on and asked == 0:
                    self.fork_goes_on()
                if "other" in stop.files and self.random.random() < .4:
                    # From now on, AFFiNE's file is right.
                    self.other = (None, None)
                files, given_up = self.files(now, self.right(now)), []
                self.write(folder, files)
                for path, text in self.files(now).items():
                    ours, base = (git(repo, "show", f"{commit}:{path}", check=False)
                                  for commit in ("source", test.base))
                    if files[path] == text and ours != base:
                        given_up.append(path)
                git(folder, "add", "-A", ".")
                self.say("answered, given up:", given_up)
                note = "Result: none\n\ndiff --git a/file b/file"
                action = functools.partial(go_on, repo, folder, given_up, note, branch)
        test.fail("It asks for ever")

    def save(self, commit, target):
        """A person has looked at this result, so what is right there is known."""
        wrong, theirs = self.check(commit, target), self.theirs(target)
        # A result that corrects nothing decides nothing.
        if git(self.test.repo, "status", "--porcelain", "--", SAVED):
            self.known = {old: known for old, known in self.known.items()
                          if not is_ancestor(self.test.repo, old, target)}
            self.known[target] = {place: value for place, value in theirs.items() if place not in wrong}
        self.test.release = self.test.commit({}, "-A", ".")

    def correct(self, old, target, branch):
        """Correct some of what is wrong on a result, and save that."""
        test, repo, now = self.test, self.test.repo, self.versions[target]
        some = {place for place in sorted(self.wrong(old, target), key=str) if self.random.random() < .7}
        right = self.right(now)
        git(repo, "switch", "-q", old)
        self.write(repo, self.files(now, {**self.found(old, now), **{place: right[place] for place in some}}))
        git(repo, "add", "-A", ".")
        git(repo, "commit", "--allow-empty", "-m", "Correct")
        git(repo, "switch", "-q", "source")
        self.say("result", old, "for", target[:10], "corrects", some)
        self.run(lambda: take(repo, old, None, branch=branch), target, branch)
        missing = some & self.wrong(branch, target)
        test.assertFalse(missing, "A correction got lost")
        self.save(branch, target)

    def step(self):
        test, chance = self.test, self.random
        self.advance()
        possible = [commit for commit in self.versions
                    if commit != test.base and is_ancestor(test.repo, test.base, commit)]
        target, branch = chance.choice(possible) if chance.random() < .25 else self.head, f"ext-upgrade-{self.count}"
        self.say("move to", target[:10])
        if self.run(lambda: rehearse(test.repo, target, branch), target, branch):
            self.save(branch, target)
        wrong = self.check(branch, target)
        self.branches.append((branch, target))
        old = self.random.choice(self.branches) if chance.random() < .4 else (branch, target) if wrong else None
        if old:
            branch, target = branch + "-corrected", old[1]
            self.correct(*old, branch)
        # The same move asks nothing again, and gives the same files.
        test.assertEqual(rehearse(test.repo, target)["tree"], git(test.repo, "rev-parse", branch + "^{tree}"))
        if chance.random() < .3 and not self.wrong(branch, target):
            self.move(branch, target)

    def move(self, branch, target):
        """The fork really moves. What it contains is no saved decision any more."""
        repo, right = self.test.repo, self.right(self.versions[target])
        git(repo, "switch", "-q", "-C", "source", branch)
        self.test.release, self.test.base = git(repo, "rev-parse", "HEAD"), target
        self.start = self.theirs(target)
        self.ours = {place: right[place] for place in self.ours if place in right and right[place] != self.start[place]}
        self.other = (self.start["other"], right["other"])
        self.known = {old: known for old, known in self.known.items()
                      if old != target and is_ancestor(repo, target, old)}
        self.branches = []
        self.say("the fork moved to", target[:10])


class RandomTest(Fork):
    """Many moves in a random order. More of them: test_upgrade.py --seeds 0:500"""

    seeds = range(3)

    def test_random_moves(self):
        for seed in self.seeds:
            with self.subTest(seed=seed):
                self.doCleanups()
                self.setUp()
                world = World(self, seed)
                try:
                    for _ in range(5):
                        world.step()
                except Exception as error:
                    shutil.rmtree(self.kept)
                    self.kept.mkdir()
                    raise AssertionError("\n".join([*world.log, f"{type(error).__name__}: {error}"])) from error


if __name__ == "__main__":
    if "--seeds" in sys.argv:
        at = sys.argv.index("--seeds")
        RandomTest.seeds = range(*map(int, sys.argv[at + 1].split(":")))
        sys.argv[at:at + 2] = ["RandomTest"]
    unittest.main()
