#!/usr/bin/env python3
"""Turn a checkout of the AFFiNE fork into Hashieh, before it is built.

    python3 brand.py apply TREE    change TREE, a throwaway copy of the sources
    python3 brand.py accept TREE   an unbranded TREE: write down that a person
                                   has read what `apply` complained about

`apply` works out everything first. If AFFiNE changed something that table.py
relies on, it prints every problem and changes nothing. Needs Python 3.10 only.
"""

import base64
import hashlib
import io
import json
import re
import sys
import zipfile
from pathlib import Path

import table as T

HERE = Path(__file__).resolve().parent
REVIEWED = HERE / "reviewed.txt"
MARKER = ".brand.json"
I18N = "packages/frontend/i18n/src/resources/"
SOURCE = re.compile(r"\.(tsx?|m?js|json|html|xml|kt|swift|plist|strings|xcstrings)$")
NOT_SHOWN = re.compile(
    r"/(node_modules|dist|lib|build|\.build|__tests__|__test__|tests?|e2e|fixtures|__fixtures__|AppTests"
    r"|androidTest|DerivedData|Pods|web|out|generated)/|\.(spec|test|stories|gen)\.|/(package|tsconfig[^/]*|components)\.json$"
)
COMMENT = re.compile(r"^\s*(//|\*|/\*|<!--|\{/\*)")
NAME = re.compile(r"(?<![\w$./@#-])(?:Better)?AFFiNE(?![\w$/])")
AN_NAME = re.compile(r"\b([Aa])n (?=(?:Better)?AFFiNE(?![\w$/]))")
# In any spelling, but not the names of functions, variables and packages.
WATCHED = re.compile(r"(?i:(?<![\w$./@#:-])(?:better)?affine(?![\w$/:.(-]|\s*[={]))|affine\.(?:pro|fail|run|vip)\b(?!-)")
ADDRESS = re.compile(
    r"(?<!(?<!//)app\.)\baffine\.(?:pro|fail|run|vip)\b(?!-)|affineassets|github\.com/toeverything"
    r"|toeverything\.(?:info|com|app|workers)|getaffineapp|affine-web-clipper|id=app\.affine|@AffineOfficial|discord\.(?:com|gg)/"
)
LOGO_IMPORT = re.compile(r"import (?:type )?\{([^}]*\bLogo1Icon\b[^}]*)\} from '@blocksuite/icons/rc';\n")


def digest(data):
    return hashlib.sha256(data if isinstance(data, bytes) else data.encode()).hexdigest()[:16]


class Brand:
    def __init__(self, tree):
        self.tree = Path(tree).resolve()
        self.problems = []
        self.texts = {}  # path -> new text
        self.files = {}  # path -> new bytes
        self.originals = {}  # sha256 of every picture that must be gone -> path
        self.seen = []  # lines of reviewed.txt for this tree
        self.keys = set()

    def problem(self, text):
        self.problems.append(text)

    def read(self, path):
        if path not in self.texts:
            try:
                self.texts[path] = (self.tree / path).read_bytes().decode()
            except FileNotFoundError:
                self.problem(f"{path}: this file is gone")
                return None
        return self.texts[path]

    # ------------------------------------------------------------- the table
    def edit(self, path, edits, text):
        for number, (kind, first, second, last) in enumerate(edits, 1):
            if kind == "sub":
                found = text.count(first)
                if found != last and not (last is None and found):
                    self.problem(f"{path}: found {found} times, not {last or 'at least once'}: {first.strip()[:110]!r}")
                    continue
                text = text.replace(first, second)
                continue
            start = text.find(first)
            end = text.find(second, start + len(first)) if start >= 0 else -1
            if end < 0:
                self.problem(f"{path}: not found: {(second if start >= 0 else first).strip()[:110]!r}")
                continue
            end += len(second)
            self.seen.append(f"cut\t{path}\t{number}\t{digest(text[start:end])}")
            text = text[:start] + last + text[end:]
        return text

    def edits(self):
        for path, edits in T.EDITS.items():
            text = self.read(path)
            if text is not None:
                self.texts[path] = self.edit(path, edits, text)

    # ----------------------------------------------------- the name in sources
    def sources(self):
        for root in T.ROOTS:
            if not (self.tree / root).is_dir():
                self.problem(f"{root}: this folder is gone")
            for file in sorted((self.tree / root).rglob("*")):
                path = file.relative_to(self.tree).as_posix()
                if SOURCE.search(path) and not NOT_SHOWN.search("/" + path) and file.is_file():
                    if path not in T.REMOVED:
                        yield path

    def protected(self, line):
        spans = [m.span() for p in T.PROTECTED for m in re.finditer(p, line)]
        spans += [
            m.span()
            for m in re.finditer(r"'([^'\n]*AFFiNE[^'\n]*)'", line)
            if m[1] in self.keys and re.search(r"(\[|i18nKey=|\bt\()\s*$", line[: m.start()] + "")
        ]
        return spans

    def name(self):
        en = json.loads((self.tree / I18N / "en.json").read_text())
        self.keys = {key for key in en if "AFFiNE" in key}
        for path in self.sources():
            text = self.read(path)
            if text is None or not re.search("AFFiNE|Logo1Icon|ffine|toeverything|discord", text):
                continue
            text = self.logo(path, text)
            true_name = re.search(T.TRUE_NAME_FILES, path)
            lines = text.split("\n")
            for i, line in enumerate(lines):
                if COMMENT.match(line):
                    continue
                if NAME.search(line) and not true_name:
                    spans = self.protected(line)

                    def new(match, spans=spans):
                        if any(a <= match.start() and match.end() <= b for a, b in spans):
                            return match[0]
                        return T.NAME

                    changed = NAME.sub(new, AN_NAME.sub(r"\1 ", line))
                    if NAME.sub(new, line) != line:
                        self.seen.append(f"text\t{path}\t{line.strip()[:300]}")
                        lines[i] = line = changed
                if ADDRESS.search(line) and not any(re.search(p, path) for p, _ in T.KEPT_ADDRESSES):
                    self.problem(f"{path}:{i + 1}: an address of AFFiNE that table.py does not know: {line.strip()[:150]}")
            self.texts[path] = "\n".join(lines)

    def logo(self, path, text):
        """The logo comes from an icon package: import ours in its place."""
        if "Logo1Icon" not in text:
            return text
        match = LOGO_IMPORT.search(text)
        if not match:
            self.problem(f"{path}: imports Logo1Icon in an unknown way")
            return text
        names = [n.strip() for n in match[1].split(",") if n.strip() and n.strip() != "Logo1Icon"]
        rest = f"import {{ {', '.join(names)} }} from '@blocksuite/icons/rc';\n" if names else ""
        own = "import { Logo1Icon } from '@affine/component/brand';\n"
        self.seen.append(f"logo\t{path}")
        return text[: match.start()] + own + rest + text[match.end() :]

    def watch(self):
        for root, kinds in T.WATCHED:
            for file in sorted((self.tree / root).rglob("*")):
                path = file.relative_to(self.tree).as_posix()
                if not re.search(kinds, path) or NOT_SHOWN.search("/" + path) or path.endswith("/tests.rs") or not file.is_file():
                    continue
                for line in (self.texts.get(path) or file.read_bytes().decode()).split("\n"):
                    if not COMMENT.match(line):
                        for match in WATCHED.finditer(line):
                            around = line[max(0, match.start() - 60) : match.end() + 60].strip()
                            self.seen.append(f"stays\t{path}\t{around}")

    # ----------------------------------------------------------- translations
    def translations(self):
        files = sorted((self.tree / I18N).glob("*.json"))
        if not files:
            self.problem(f"{I18N}: no translations found")
        for file in files:
            language = file.stem
            raw = file.read_text()
            data = json.loads(raw)
            name = T.NAME_FA if language == "fa" else T.NAME

            def change(value, key):
                if isinstance(value, dict):
                    return {k: change(v, f"{key}.{k}" if key else k) for k, v in value.items()}
                if not isinstance(value, str) or re.search(T.TRUE_NAME, key):
                    return value
                new = re.sub(T.CUT_TEXTS[key], "", value) if key in T.CUT_TEXTS else value
                for pattern, by in (*T.GRAMMAR.get(language, []), *T.TRANSLATIONS):
                    new = re.sub(pattern, name if by is None else by, new)
                if language == "en" and new != value:
                    self.seen.append(f"i18n\t{key}\t{json.dumps(value, ensure_ascii=False)}")
                if ADDRESS.search(new):
                    self.problem(f"{file.name}: {key}: an address of AFFiNE: {new[:150]}")
                return new

            tail = raw[len(raw.rstrip("\n")) :]
            new = json.dumps(change(data, ""), ensure_ascii=False, indent=2) + tail
            if new != raw:
                self.texts[I18N + file.name] = new

    # ----------------------------------------------------------- sample notes
    def notes(self):
        for path, plan in T.ZIPS.items():
            try:
                old = zipfile.ZipFile(self.tree / path)
            except FileNotFoundError:
                self.problem(f"{path}: this file is gone")
                continue
            members = {n: old.read(n) for n in old.namelist() if not n.startswith("__MACOSX") and not n.endswith("/")}
            pages = [n for n in members if n.endswith(".snapshot.json")]
            joined = "\0".join(members[n].decode() for n in pages)
            joined = self.edit(path, plan.get("text", []), joined)
            for old_id, asset in plan.get("pictures", {}).items():
                picture = (HERE / "assets" / asset).read_bytes()
                new_id = base64.urlsafe_b64encode(hashlib.sha256(picture).digest()).decode()
                found = [n for n in members if Path(n).stem == old_id]
                if len(found) != 1 or old_id not in joined:
                    self.problem(f"{path}: the picture {old_id} is gone")
                    continue
                self.originals[hashlib.sha256(members.pop(found[0])).hexdigest()] = f"{path}: {asset}"
                members[f"assets/{new_id}.png"] = picture
                joined = joined.replace(old_id, new_id)
            for n in members:
                if n.endswith(".json") and n not in pages:
                    members[n] = NAME.sub(T.NAME, members[n].decode()).encode()
            remove, unlink = set(plan.get("remove", [])), set(plan.get("unlink", []))
            for n, text in zip(pages, joined.split("\0")):
                page = json.loads(text)
                self.prune(page["blocks"], remove, unlink)
                members[n] = json.dumps(page, ensure_ascii=False, indent=2).encode()
                if re.search(r"(?i)\baffine\b(?![:-])", members[n].decode()):
                    self.problem(f"{path}: {n} still speaks of AFFiNE")
            shown = "".join(members[n].decode() for n in pages)
            for n in [n for n in members if n.startswith("assets/") and "remove" in plan]:
                if Path(n).stem not in shown:
                    del members[n]
            for left in remove | unlink:
                self.problem(f"{path}: the block {left} is gone")
            out = io.BytesIO()
            with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as new:
                for n in sorted(members):
                    new.writestr(zipfile.ZipInfo(n, (1980, 1, 1, 0, 0, 0)), members[n], zipfile.ZIP_DEFLATED)
            self.originals[hashlib.sha256((self.tree / path).read_bytes()).hexdigest()] = path
            self.files[path] = out.getvalue()

    def prune(self, root, remove, unlink):
        gone = set(remove)

        def walk(block):
            if block["id"] in unlink:
                unlink.discard(block["id"])
                for part in block["props"]["text"]["delta"]:
                    part.get("attributes", {}).pop("link", None)
            kept = []
            for child in block["children"]:
                if child["id"] in gone:
                    remove.discard(child["id"])
                else:
                    walk(child)
                    kept.append(child)
            block["children"] = kept

        walk(root)
        for block in root["children"]:
            elements = block["props"].get("elements")
            if not isinstance(elements, dict):
                continue
            for key, element in list(elements.items()):
                ends = {element.get(e, {}).get("id") for e in ("source", "target") if isinstance(element.get(e), dict)}
                if ends & gone:
                    del elements[key]
                    continue
                members = element.get("children")
                if isinstance(members, dict) and isinstance(members.get("json"), dict):
                    members["json"] = {k: v for k, v in members["json"].items() if k not in gone}

    # --------------------------------------------------------------- pictures
    def pictures(self):
        for path, asset in T.ASSETS.items():
            file = self.tree / path
            if not file.is_file():
                self.problem(f"{path}: this picture is gone")
                continue
            self.originals[hashlib.sha256(file.read_bytes()).hexdigest()] = path
            self.files[path] = (HERE / "assets" / asset).read_bytes()
        for path in T.REMOVED:
            file = self.tree / path
            if not file.is_file():
                self.problem(f"{path}: this file is gone already")
                continue
            self.originals[hashlib.sha256(file.read_bytes()).hexdigest()] = path
            self.files[path] = None
        for path, new in T.RENAMED.items():
            if not (self.tree / path).is_file() or (self.tree / new).exists():
                self.problem(f"{path}: cannot be renamed to {new}")
                continue
            self.files[path], self.files[new] = None, (self.tree / path).read_bytes()
        for path, asset in T.NEW_FILES.items():
            if (self.tree / path).exists():
                self.problem(f"{path}: AFFiNE has a file with this name now")
            self.files[path] = (HERE / "assets" / asset).read_bytes()
        known = {*T.ASSETS, *T.REMOVED, *T.RENAMED, *T.ZIPS}
        for root in ("packages/frontend", "packages/backend", "blocksuite", "tools"):
            for file in sorted((self.tree / root).rglob("*")):
                path = file.relative_to(self.tree).as_posix()
                if re.search(T.PICTURE, path) and path not in known and file.is_file() and not NOT_SHOWN.search("/" + path):
                    self.seen.append(f"picture\t{path}\t{digest(file.read_bytes())}")

    def licenses(self):
        parts = [(HERE / "assets/licenses.txt").read_text().rstrip()]
        for path in T.LICENSE_FILES:
            file = self.tree / path
            if file.is_file():
                parts.append(f"{'=' * 72}\n{path}\n{'=' * 72}\n\n{file.read_text().strip()}")
            else:
                self.problem(f"{path}: this licence is gone")
        self.files[T.LICENSES] = ("\n\n".join(parts) + "\n").encode()

    # ------------------------------------------------------------------------
    def plan(self):
        self.edits()
        self.name()
        self.watch()
        self.translations()
        self.notes()
        self.pictures()
        self.licenses()

    def compare(self):
        reviewed = REVIEWED.read_text().splitlines() if REVIEWED.exists() else []
        before, now = set(reviewed), set(self.seen)
        for line in self.seen:
            if line not in before:
                self.problem("not reviewed yet: " + line.replace("\t", "  "))
        for line in reviewed:
            if line not in now:
                self.problem("reviewed, but not there any more: " + line.replace("\t", "  "))

    def write(self):
        # If this breaks off, the tree is of no use any more, and says so.
        (self.tree / MARKER).write_text(json.dumps({"unfinished": True}) + "\n")
        changed = {}
        for path, text in self.texts.items():
            if (self.tree / path).read_bytes() != text.encode():
                changed[path] = text.encode()
        changed.update(self.files)
        for path, data in changed.items():
            file = self.tree / path
            if data is None:
                file.unlink()
            else:
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(data)
        marker = {"name": T.NAME, "files": sorted(changed), "pictures": self.originals}
        (self.tree / MARKER).write_text(json.dumps(marker, indent=1) + "\n")
        return changed


def main(arguments):
    if len(arguments) != 2 or arguments[0] not in ("apply", "accept"):
        sys.exit(__doc__)
    command, tree = arguments
    brand = Brand(tree)
    if not (brand.tree / "packages/frontend/core").is_dir():
        sys.exit(f"{tree} is not an AFFiNE tree")
    if (brand.tree / MARKER).exists():
        if json.loads((brand.tree / MARKER).read_text()).get("unfinished"):
            sys.exit(f"{tree} is half branded: writing broke off. Delete it and start from a new copy.")
        sys.exit(f"{tree} is branded already")
    if command == "apply" and (brand.tree / ".git").exists():
        sys.exit(f"{tree} is a git checkout. Brand a copy: git archive HEAD | tar x -C COPY")
    brand.plan()
    if command == "accept":
        REVIEWED.write_text("\n".join(dict.fromkeys(brand.seen)) + "\n")
        print(f"reviewed.txt: {len(set(brand.seen))} lines")
    else:
        brand.compare()
    if brand.problems:
        print("\n".join(brand.problems), file=sys.stderr)
        sys.exit(f"{len(brand.problems)} problems. Nothing in {tree} was changed. See tools/brand/README.md.")
    if command == "apply":
        print(f"{T.NAME}: {len(brand.write())} files changed in {brand.tree}")


if __name__ == "__main__":
    main(sys.argv[1:])
