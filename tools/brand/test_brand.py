"""python3 -B tools/brand/test_brand.py   (needs only git and Python)

Fails when AFFiNE, or this fork, changed something the brand relies on. Then run
`brand.py apply` on a copy to see the list, and see README.md.
"""

import ast
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
ABOUT = "packages/frontend/core/src/desktop/dialogs/setting/general-setting/about/index.tsx"
TITLE = "tools/cli/src/rspack-shared/template.html"


def brand(command, tree):
    return subprocess.run([sys.executable, "-B", HERE / "brand.py", command, tree], capture_output=True, text=True)


def scan(tree, *outputs):
    return subprocess.run([sys.executable, "-B", HERE / "scan.py", "--tree", tree, *outputs], capture_output=True, text=True)


class BrandTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.folder = tempfile.TemporaryDirectory()
        cls.tree = Path(cls.folder.name) / "tree"
        cls.tree.mkdir()
        archive = subprocess.Popen(["git", "-C", ROOT, "archive", "HEAD"], stdout=subprocess.PIPE)
        subprocess.run(["tar", "x", "-C", cls.tree], stdin=archive.stdout, check=True)
        assert archive.wait() == 0

    @classmethod
    def tearDownClass(cls):
        cls.folder.cleanup()

    def test_0_no_file_is_in_the_table_twice(self):
        for part in ast.walk(ast.parse((HERE / "table.py").read_text())):
            if isinstance(part, ast.Dict):
                keys = [ast.unparse(key) for key in part.keys if key]
                self.assertEqual([key for key in set(keys) if keys.count(key) > 1], [])  # the first would be lost

    # In this order: the last test is the one that changes the tree.
    def test_1_a_change_of_affine_stops_it_before_it_writes(self):
        for path, old, new in (
            (TITLE, "<title>AFFiNE</title>", "<title>AFFiNE.</title>"),  # the table looks for it
            (ABOUT, "      <SettingWrapper title={t['com.affine.aboutAFFiNE.legal.title']()}>", "      <SettingWrapper wide title={t['com.affine.aboutAFFiNE.legal.title']()}>"),
            ("packages/frontend/core/src/desktop/router.tsx", "import ", "const a = 'Get AFFiNE';\nimport "),  # a new text
            ("packages/frontend/core/src/desktop/router.tsx", "import ", "const a = 'https://affine.pro/new';\nimport "),  # a new link
            ("packages/backend/native/src/lib.rs", "mod ", 'const A: &str = "Welcome to AFFiNE";\nmod '),  # a new text in Rust
        ):
            with self.subTest(new):
                file = self.tree / path
                before = file.read_text()
                self.assertIn(old, before)
                changed = before.replace(old, new, 1)
                file.write_text(changed)
                result = brand("apply", self.tree)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(path, result.stderr)
                self.assertIn("Nothing in", result.stderr)
                self.assertEqual(file.read_text(), changed)
                self.assertFalse((self.tree / ".brand.json").exists())
                file.write_text(before)

    def test_2_a_checkout_is_never_changed(self):
        (self.tree / ".git").mkdir()
        self.assertIn("git checkout", brand("apply", self.tree).stderr)
        (self.tree / ".git").rmdir()

    def test_2_a_copy_that_was_written_by_half_is_refused(self):
        # A file that cannot be written, in the middle of the others.
        code = f"import sys; sys.path.insert(0, {str(HERE)!r}); import brand; from pathlib import Path\n"
        code += "write = Path.write_bytes\ndef full(file, data):\n    if file.name == 'template.html': raise OSError('disk full')\n    return write(file, data)\n"
        code += "Path.write_bytes = full\nbrand.main(sys.argv[1:])"
        with tempfile.TemporaryDirectory() as folder:
            copy = Path(folder) / "tree"
            subprocess.run(["cp", "-r", self.tree, copy], check=True)
            broken = subprocess.run([sys.executable, "-B", "-c", code, "apply", copy], capture_output=True, text=True)
            self.assertIn("disk full", broken.stderr)
            self.assertIn("half branded", brand("apply", copy).stderr)
            self.assertIn("half branded", scan(copy, copy / "tools").stderr)

    def test_3_apply(self):
        result = brand("apply", self.tree)
        self.assertEqual(result.returncode, 0, result.stderr)
        marker = json.loads((self.tree / ".brand.json").read_text())
        self.assertGreater(len(marker["files"]), 200)
        self.assertIn("<title>Hashieh</title>", (self.tree / TITLE).read_text())
        resources = self.tree / "packages/frontend/i18n/src/resources"
        for language, expected in (("en", "Reload Hashieh"), ("fa", "بارگذاری مجدد حاشیه")):
            messages = json.loads((resources / f"{language}.json").read_text())
            self.assertEqual(messages["com.affine.error.reload"], expected)
            display_name = "حاشیه" if language == "fa" else "Hashieh"
            for key in ("confirm.transfer-import-message", "ai-controls.automatic",
                        "compatibility.update", "compatibility.runtime"):
                text = messages["com.affine.plugins." + key]
                self.assertIn(display_name, text)
                self.assertNotIn("AFFiNE", text)
        # Brand the labels while keeping file extensions and mail identifiers.
        host = self.tree / "packages/frontend/plugin-host/src"
        self.assertIn("Hashieh .bs.zip", (host / "native-transfer-review.ts").read_text())
        self.assertIn("Hashieh computes this field", (host / "database-cells.ts").read_text())
        dialogs = self.tree / "packages/frontend/apps/electron/src/helper/dialog"
        backups = (dialogs / "workspace-backups.ts").read_text()
        self.assertIn("extensions: ['affine'], name: 'Hashieh'", backups)
        self.assertIn("extensions: ['affine', 'db'], name: 'Hashieh'", backups)
        mail = self.tree / "packages/backend/server/src/mails"
        self.assertIn("RecordActivity: make(RecordActivity, 'New activity in Hashieh')",
                      (mail / "index.tsx").read_text())
        self.assertIn("Open Notifications in Hashieh", (mail / "record-activity.tsx").read_text())
        self.assertIn("branded already", brand("apply", self.tree).stderr)
        # Nothing that decides about plans and licences is touched.
        for path in marker["files"]:
            self.assertNotRegex(path, r"/(entitlement|license(?!s/)|payment|quota)[^/]*(/|\.(ts|rs)$)")

    def test_4_scan(self):
        output = Path(self.folder.name) / "output"
        output.mkdir()
        (output / "a.js").write_text('t["Enable AFFiNE Cloud"]();x.aboutAFFiNE()')
        self.assertEqual(scan(self.tree, output).returncode, 0)
        for text in ('"Welcome to AFFiNE"', '"https://affine.pro/blog"', "mail support@toeverything.info", "d='m21.602 18.535-1.456'"):
            (output / "a.js").write_text(text)
            self.assertEqual(scan(self.tree, output).returncode, 1, text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
