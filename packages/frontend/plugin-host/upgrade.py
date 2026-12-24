"""Move the fork onto a newer AFFiNE in a separate folder. Never switch, push or deploy.

The fork's whole change is merged once, so each file conflicts at most once,
and is then written as three commits: host, seams, distribution. The published
commits stay as they are. What a person decides is saved in upgrades/ and used
by every later run. See tools/extensions/README.md.
"""

import argparse
import difflib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[3]
UPSTREAM = "https://github.com/toeverything/AFFiNE.git"
HOST = "packages/frontend/plugin-host/"
SAVED = HOST + "upgrades/"
REVIEWED = "reviewed.txt"
WORKSPACE = {"yarn.lock", "tools/utils/src/workspace.gen.ts"}
PROJECT = "packages/frontend/apps/ios/App/App.xcodeproj/project.pbxproj"
RESOURCES = "packages/frontend/i18n/src/resources/"
COUNTS = "packages/frontend/i18n/src/i18n-completenesses.json"
GENERATED = "packages/frontend/i18n/src/i18n.gen.ts"
PATCHES = ".yarn/patches/"
STAGES = {"host": None, "seams": "seams", "distribution": "shift"}
SHA = re.compile("[0-9a-f]{40}")
RUST = "packages/backend/native/src/"
PARSER = RUST + "runtime/storage_runtime/doc_blob_refs.rs"
PLUGIN_REFS = RUST + "runtime/plugin_blob_refs.rs"
OURS, OLD, SPLIT, THEIRS = b"<<<<<<< AFFiNE\n", b"||||||| before\n", b"=======\n", b">>>>>>> fork\n"
STATE = "affine-upgrade.json"


class NeedsPerson(RuntimeError):
    """The two sides cannot be joined without a decision."""

    def __init__(self, message, files):
        super().__init__(message)
        self.files = files


def git(repo, *args, check=True, ok=(0,), stdin=None, raw=False, date=None):
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GIT_LITERAL_PATHSPECS="1")
    for role in ("AUTHOR", "COMMITTER"):
        env[f"GIT_{role}_NAME"] = "b00tkitism"
        env[f"GIT_{role}_EMAIL"] = "alom4hdi@gmail.com"
        if date:
            env[f"GIT_{role}_DATE"] = date
    result = subprocess.run(
        ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false",
         "-c", "commit.gpgSign=false", *args],
        cwd=repo, env=env, capture_output=True, timeout=600,
        input=stdin.encode("utf-8", "surrogateescape") if stdin is not None else None,
    )
    out, error = (data.decode("utf-8", "surrogateescape") for data in (result.stdout, result.stderr))
    if result.returncode not in ok:
        if check:
            raise RuntimeError(error.strip() or out.strip() or f"{args[0]} failed: {result.returncode}")
        return None
    return result.stdout if raw else out.rstrip("\n")


def resolve(repo, target):
    if SHA.fullmatch(target):
        if not git(repo, "rev-parse", "--verify", "-q", target + "^{commit}", check=False):
            git(repo, "fetch", "--no-tags", UPSTREAM, target)
        return git(repo, "rev-parse", "--verify", target + "^{commit}")
    ref = target if target.startswith("refs/tags/") else "refs/heads/" + target
    git(repo, "check-ref-format", ref)
    rows = git(repo, "ls-remote", "--refs", "--exit-code", UPSTREAM, ref)
    matches = [sha for sha, name in map(str.split, rows.splitlines()) if name == ref]
    if len(matches) != 1 or not SHA.fullmatch(matches[0]):
        raise RuntimeError("Cannot pin the requested upstream ref")
    pinned = matches[0]
    if not git(repo, "rev-parse", "--verify", "-q", pinned + "^{commit}", check=False):
        git(repo, "fetch", "--no-tags", UPSTREAM, ref)
        # Compare the advertised object before peeling an annotated tag.
        # A forced update may have removed the advertised object altogether.
        if git(repo, "rev-parse", "--verify", "FETCH_HEAD") != pinned:
            raise RuntimeError("Upstream changed during fetch. Retry with a consistent base.")
    return git(repo, "rev-parse", pinned + "^{commit}")


def paths(repo, before, after):
    names = git(repo, "diff", "--no-renames", "--name-only", "-z", before, after)
    return set(filter(None, names.split("\0")))


def entry(repo, tree, path):
    """Return "<mode> <blob>" of a file in a tree, or "none"."""
    row = git(repo, "ls-tree", "-z", tree, "--", path)
    return " ".join(row.split("\t")[0].split()[::2]) if row else "none"


def content(repo, tree, path):
    found = entry(repo, tree, path)
    return git(repo, "cat-file", "blob", found.split()[1], raw=True) if found.startswith("100") else None


def snapshot(repo):
    # Everything here was written by this command, also where .gitignore matches.
    git(repo, "add", "-A", "-f", ".")
    return git(repo, "write-tree")


def is_ancestor(repo, old, new):
    return git(repo, "merge-base", "--is-ancestor", old, new, check=False) is not None


# The fork's own history


def fork_base(repo, release):
    """Return AFFiNE's commit below the fork.

    Published history only grows, so the base cannot be a fixed distance from
    the release. It is the parent of the one commit that added the host.
    """
    added = git(repo, "log", "--full-history", "--diff-filter=A", "--format=%H", release,
                "--", HOST + "package.json").split()
    if len(added) != 1:
        raise RuntimeError(f"Expected exactly one commit to add the host, found {len(added)}")
    return git(repo, "rev-parse", "--verify", added[0] + "^")


def fork_series(repo, release):
    """Return the base and every (commit, parent) above it, oldest first."""
    base = fork_base(repo, release)
    series = git(repo, "rev-list", "--reverse", "--topo-order", "--parents", base + ".." + release)
    commits = [line.split() for line in series.splitlines()]
    parent = base
    for row in commits:
        if row[1:] != [parent]:
            raise RuntimeError("Expected linear history above the upstream base")
        parent = row[0]
    if len(commits) < len(STAGES):
        raise RuntimeError("Expected commits in this order: host, seams, distribution")
    for stage, (commit, parent) in zip(STAGES, commits):
        files = paths(repo, parent, commit)
        host_files = {name for name in files if name.startswith(HOST)}
        if stage == "host":
            valid = HOST + "package.json" in files and files - host_files <= WORKSPACE
        else:
            valid = host_files == {HOST + "test/" + STAGES[stage] + ".test.mjs"}
        if not valid:
            raise RuntimeError(f"Unexpected {stage} boundary in {commit}")
    return base, commits


def write_layers(repo, base, commits, target, tree):
    """Write the merged tree as one commit for each layer. Every file has one layer."""
    release = commits[-1][0]
    _, seams, distribution = [paths(repo, parent, commit) for commit, parent in commits[:3]]

    def layer(path):
        for stage, test in STAGES.items():
            if test and path == HOST + "test/" + test + ".test.mjs":
                return stage
        if path.startswith(HOST) or path in WORKSPACE:
            return "host"
        # Fixes after the first three commits can add files that none of them has.
        shipping = path in distribution or path.startswith((".github/", "tools/extensions/"))
        return "distribution" if shipping and path not in seams else "seams"

    rows = git(repo, "ls-tree", "-r", "-z", tree).split("\0")
    files = {row.split("\t", 1)[1]: row.split("\t")[0].split() for row in rows if row}
    changed = sorted(paths(repo, target, tree))
    authors = git(repo, "log", "--format=%(trailers:key=Co-Authored-By)", base + ".." + release)
    trailers = "\n".join(sorted(set(filter(None, authors.splitlines()))))
    date = git(repo, "log", "-1", "--format=%cI", release)
    head, stages = target, []
    for stage, (commit, _) in zip(STAGES, commits):
        own = [path for path in changed if layer(path) == stage]
        if not own:
            raise RuntimeError(f"Nothing is left of the {stage} layer")
        git(repo, "read-tree", head)
        gone = "0 " + "0" * 40
        git(repo, "update-index", "-z", "--index-info", stdin="".join(
            f"{' '.join(files[path][::2]) if path in files else gone}\t{path}\0" for path in own))
        message = (git(repo, "log", "-1", "--format=%s", commit) + f"\n\nThe {stage} layer of {release}, "
                   f"which has {len(commits)} commits on\nAFFiNE {base}. Moved to\nAFFiNE {target}.\n\n{trailers}\n")
        # A fixed date gives the same commit on every machine.
        head = git(repo, "commit-tree", git(repo, "write-tree"), "-p", head, stdin=message, date=date)
        stages.append(dict(stage=stage, commit=head, files=len(own)))
    if git(repo, "rev-parse", head + "^{tree}") != tree:
        raise RuntimeError("The three layers do not add up to the merged tree")
    git(repo, "update-ref", "--no-deref", "HEAD", head)
    return stages


# Conflicts that need no person


def merge(repo, base, target, release):
    """Merge the whole fork. Return the tree, the conflicting files and git's reasons."""
    # The names are what git writes beside the conflict markers.
    for name, commit in (("before", base), ("AFFiNE", target), ("fork", release)):
        git(repo, "update-ref", "refs/heads/" + name, commit)
    fields = git(repo, "-c", "merge.conflictStyle=zdiff3", "merge-tree", "--write-tree", "-z",
                 "--messages", "--merge-base=before", "AFFiNE", "fork", ok=(0, 1)).split("\0")
    sides, reasons, at = {}, {}, 1
    while at < len(fields) and fields[at]:
        meta, path = fields[at].split("\t", 1)
        mode, blob, stage = meta.split()
        sides.setdefault(path, {})[int(stage)] = f"{mode} {blob}"
        at += 1
    at += 1
    while at < len(fields) and fields[at].strip():
        count = int(fields[at])
        kind, text = fields[at + count + 1:at + count + 3]
        if kind.startswith("CONFLICT") and kind != "CONFLICT (contents)":
            for path in fields[at + 1:at + count + 1]:
                reasons.setdefault(path, []).append(text.strip())
        at += count + 3
    return fields[0], sides, reasons


def reconcile_versions(repo, sides):
    # Accept only disjoint numeric version and branding edits. Compare the
    # original bytes, including line endings, and refuse mode changes.
    if set(sides) != {1, 2, 3} or any(not side.startswith("100644 ") for side in sides.values()):
        return False
    version = re.compile(rb"\s*(MARKETING_VERSION|CURRENT_PROJECT_VERSION) = \d+(?:\.\d+)*;")
    brand = re.compile(rb"\s*(DEVELOPMENT_TEAM|PRODUCT_BUNDLE_IDENTIFIER) = [^;]+;")
    lines = [git(repo, "cat-file", "blob", sides[stage].split()[1], raw=True).splitlines(keepends=True)
             for stage in (1, 2, 3)]
    if len(set(map(len, lines))) != 1:
        return False
    merged = []
    counts = [0, 0]
    for old, new, fork in zip(*lines, strict=True):
        if old != new and old != fork:
            return False
        for i, (other, pattern) in enumerate(((new, version), (fork, brand))):
            if old != other:
                a, b = pattern.fullmatch(old.rstrip()), pattern.fullmatch(other.rstrip())
                if not a or not b or a[1] != b[1]:
                    return False
                counts[i] += 1
        merged.append(new if old == fork else fork)
    if not all(counts):
        return False
    (repo / PROJECT).write_bytes(b"".join(merged))
    return True


def split_lines(data):
    parts = data.split(b"\n")
    return [part + b"\n" for part in parts[:-1]] + parts[-1:] * bool(parts[-1])


def conflicts(data):
    """Return (first line, line after, AFFiNE's text, old text, our text) for each conflict."""
    found, lines, marks = [], split_lines(data), {}
    for number, line in enumerate(lines):
        if line == OURS:
            marks = {OURS: number}
        elif line in (OLD, SPLIT) and OURS in marks:
            marks.setdefault(line, number)
        elif line == THEIRS and len(marks) == 3:
            a, b, c = marks[OURS], marks[OLD], marks[SPLIT]
            found.append((a, number + 1, lines[a + 1:b], lines[b + 1:c], lines[c + 1:number]))
            marks = {}
    return found


def has_markers(data):
    return any(line in (OURS, OLD, THEIRS) for line in split_lines(data or b""))


NUMBER = re.compile(rb"(.*\bconst )PARSER_VERSION: i32 = (\d+);\n")
OWN_NUMBER = re.compile(rb"const AFFINE_PARSER_VERSION: i32 = (\d+);")
OWN_FORMULA = re.compile(rb"(.*\bconst )PARSER_VERSION: i32 = PLUGIN_PARSER_VERSION \* 1_000_000 \+ AFFINE_PARSER_VERSION;")


def raise_parser_version(data):
    """Take AFFiNE's new number into ours, if the number is all that AFFiNE changed there."""
    lines = split_lines(data)
    for first, after, theirs, old, ours in reversed(conflicts(data)):
        numbers = [NUMBER.fullmatch(line) for line in theirs]
        own = b"".join(ours)
        if (len(old) == 1 and NUMBER.fullmatch(old[0]) and sum(map(bool, numbers)) == 1 and
                OWN_NUMBER.search(own) and OWN_FORMULA.search(own)):
            at = next(i for i, match in enumerate(numbers) if match)
            own = OWN_NUMBER.sub(b"const AFFINE_PARSER_VERSION: i32 = " + numbers[at][2] + b";", own)
            own = OWN_FORMULA.sub(lambda match: match[0].replace(match[1], numbers[at][1], 1), own)
            lines[first:after] = theirs[:at] + [own] + theirs[at + 1:]
    return b"".join(lines)


def translation_counts(repo):
    """Match the percentages written by packages/frontend/i18n/build.ts."""
    files = (repo / RESOURCES).glob("*.json")
    keys = {file.stem: set(json.loads(file.read_text("utf-8"))) for file in files}
    counts = {}
    for language in json.loads(git(repo, "show", "HEAD:" + COUNTS)).keys() | keys.keys():
        if language in keys:
            parent, _, variant = language.partition("-")
            own = keys[language] | (keys.get(parent, set()) if variant else set())
            # The generator rounds this same floating-point expression.
            counts[language] = min(math.ceil(len(own) / len(keys["en"]) * 100), 100)
    return json.dumps(dict(sorted(counts.items(), key=lambda row: row[0] + ".json")), indent=2) + "\n"


# Saved decisions: upgrades/<AFFiNE commit>/<path of the file>.patch
#
# Each is the difference between git's merge, with its conflict markers, and the
# right file. For every file only the last decision counts. It is used if it fits
# as a whole, in the place and for the conflict it was made for. If not, a person
# has to decide, so that no decision gets lost or replaced by an older one.


def read_saved(file):
    """Return the lines above the diff, as a dictionary, and the (heading, old, new) hunks."""
    head, _, diff = file.read_bytes().partition(b"\ndiff --git ")
    facts = dict(line.split(": ", 1) for line in head.decode().splitlines() if ": " in line)
    if mode := re.search(rb"^new (?:file )?mode (\d+)$", diff, re.M):
        facts["Mode"] = mode[1].decode()
    hunks, lines, at = [], split_lines(diff), 0
    while at < len(lines):
        size = re.match(rb"@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@ ?(.*)", lines[at])
        at += 1
        if not size:
            continue
        want, sides = [int(count or 1) for count in size.groups()[:2]], ([], [])
        while any(want) or lines[at:at + 1] and lines[at].startswith(b"\\"):
            sign, text = lines[at][:1], lines[at][1:]
            for side, other in enumerate((b"+", b"-")):
                if sign == b"\\" and last != other:
                    sides[side][-1] = sides[side][-1][:-1]
                elif sign not in (b"\\", other):
                    sides[side].append(text)
                    want[side] -= 1
            last, at = sign, at + 1
        hunks.append((size[3], *sides))
    return facts, hunks


def heading(lines, at):
    """Return what git writes behind @@: the function, class or section that a place is in."""
    return next((line[:80].rstrip() for line in reversed(lines[:at]) if re.match(rb"[A-Za-z_$]", line)), b"")


def fit(data, hunks):
    """Replace each hunk that occurs exactly once, below the same heading.

    A hunk that AFFiNE has by now needs nothing. Return the text and the hunks
    that do not fit.
    """
    if data is None:
        new_file = len(hunks) == 1 and not hunks[0][1]
        return (b"".join(hunks[0][2]), []) if new_file else (None, hunks)
    lines, found, left = split_lines(data), [], []
    for title, old, new in hunks:
        for side in filter(None, (old, new)):
            places = [at for at in range(len(lines) - len(side) + 1) if lines[at:at + len(side)] == side]
            if places:
                break
        else:
            places = []
        if len(places) != 1 or heading(lines, places[0]) != title or found and places[0] < found[-1][1]:
            left.append((title, old, new))
        else:
            found.append((places[0], places[0] + len(side), new))
    for first, after, new in reversed(found):
        lines[first:after] = new
    return b"".join(lines), left


def put(repo, path, found):
    """Write "<mode> <blob>" or "none" to the folder."""
    if found == "none":
        (repo / path).unlink(missing_ok=True)
    else:
        git(repo, "update-index", "--add", "--cacheinfo", found.replace(" ", ",") + "," + path)
        git(repo, "checkout-index", "-f", "--", path)


def difference(old, new):
    rows = list(difflib.unified_diff(old.splitlines(), new.splitlines(), n=1, lineterm=""))[2:]
    return [row for row in rows if not row.startswith("@@")]


def saved_folders(repo, source, base, target):
    """Return (folder, commit, place), the one that counts first, and the finished ones.

    The place is "inside" the history of target, "later" or "apart" from it. What
    is apart comes first, because AFFiNE rewrote its history or the target is a
    release, and nobody has looked at that decision for this AFFiNE.
    """
    current, finished = [], []
    for folder in sorted((source / SAVED).glob("[0-9a-f]" * 10)):
        commit = git(repo, "rev-parse", "--verify", "-q", folder.name + "^{commit}", check=False)
        if commit and is_ancestor(repo, commit, base):
            finished.append(folder)
            continue
        place = ("apart" if not commit else "inside" if is_ancestor(repo, commit, target) else
                 "later" if is_ancestor(repo, target, commit) else "apart")
        age = int(git(repo, "rev-list", "--count", f"{base}..{commit}")) if commit else math.inf
        current.append((("later", "inside", "apart").index(place), age, folder, commit, place))
    current.sort(key=lambda row: row[:2], reverse=True)
    return [row[2:] for row in current], finished


def use_saved(repo, folders, move, unsettled):
    """Apply the last decision about each file. What cannot settle its file goes to unsettled.

    Return the paths that decisions settle, those that we gave up, and what
    AFFiNE did to each path.
    """
    last, settled, given_up, notes = {}, {}, set(), {}
    for folder, commit, place in folders:
        for file in sorted(folder.rglob("*.patch")):
            path = file.relative_to(folder).as_posix()[:-len(".patch")]
            if place == "later" and path not in unsettled:
                print(f"Not used, because it was made for the later AFFiNE {folder.name}: {path}")
            else:
                last.setdefault(path, (folder.name, commit if place == "inside" else move["base"], place, file))
    for path, (name, commit, place, file) in last.items():
        facts, hunks = read_saved(file)
        merged, data = entry(repo, move["start"], path), content(repo, move["start"], path)
        if path not in unsettled:
            hunks = [hunk for hunk in hunks if not has_markers(b"".join(hunk[1]))]
            if not hunks and "Mode" not in facts and facts.get("Merged") != merged and (
                    facts.get("Result", "as merged") == "as merged"):
                print(f"Not needed, because git now joins the file by itself: {path} ({name})")
                continue
        conflict = move["reasons"].get(path, "")
        now = entry(repo, move["target"], path)
        notes[path] = [conflict] * bool(conflict)
        if path in move["renamed"]:
            notes[path].append("AFFiNE moved it to " + move["renamed"][path])
        elif now != entry(repo, commit, path):
            notes[path].append("AFFiNE deleted it" if now == "none" else "AFFiNE has changed it since. Read it too")
        left, done = [], True
        if "Result" in facts:
            whole = done = facts["Merged"] == merged
            found = merged if facts["Result"] == "as merged" else facts["Result"]
        else:
            result, left = fit(data, hunks)
            whole, done = not left and not has_markers(result), len(left) < len(hunks) or not hunks
            if result is not None:
                blob = git(repo, "hash-object", "-w", "--stdin", stdin=result.decode("utf-8", "surrogateescape"))
                found = facts.get("Mode", merged[:6]) + " " + blob
            else:
                done = False
        if done:
            put(repo, path, found)
        if whole and facts.get("Conflict", "") == conflict and (place == "inside" or path in unsettled):
            settled[path] = name
            unsettled.pop(path, None)
            if facts.get("Our change") == "dropped":
                given_up.add(path)
            continue
        reasons = unsettled.setdefault(path, [])
        reasons += [note for note in notes[path] if note not in reasons]
        if place == "apart":
            reasons.append(f"what was saved for {name} belongs to an AFFiNE that is not part of this one")
        if done:
            reasons.append(f"what was saved for {name} " + (
                "fits, and is done. Is it still right?" if whole else "fits only in part, and that part is done"))
        elif "Result" in facts:
            reasons.append(f"what was saved for {name} was to " + {
                "none": "delete it", "as merged": "keep what git made"}.get(facts["Result"], "take one side as it is"))
        # Conflict markers show themselves. A saved change elsewhere in the file does not.
        missing = [row for _, old, new in left if not has_markers(b"".join(old)) for row in difference(
            *(b"".join(side).decode("utf-8", "replace") for side in (old, new)))]
        if missing:
            reasons.append("\n      ".join([f"this saved change for {name} no longer fits. Write it in by hand, or "
                                           "decide that it is not needed:", *missing]))
    return settled, given_up, notes


def save(repo, folder, move, final, path, dropped, note):
    """Write one decision, and make sure that it leads to the same file again."""
    start, conflict = move["start"], move["reasons"].get(path)
    before, after = entry(repo, start, path), entry(repo, final, path)
    head = [note] * bool(note) + [""] * bool(note) + ["Our change: dropped"] * dropped
    head += [f"Conflict: {conflict}"] * bool(conflict)
    data, wanted = content(repo, start, path), content(repo, final, path)
    file = folder / (path + ".patch")
    file.parent.mkdir(parents=True, exist_ok=True)
    if before != after and wanted is not None and before[:3] in ("100", "non"):
        # Lines around a change make its place clear. Take more if it is not.
        for around in (3, 12, 100_000):
            diff = git(repo, "diff", "--no-color", "--no-ext-diff", "--no-renames", "--src-prefix=a/",
                       "--dst-prefix=b/", f"-U{around}", start, final, "--", path, raw=True)
            file.write_bytes("\n".join(head).encode() + b"\n" + diff)
            facts, hunks = read_saved(file)
            if ("Result" not in facts and fit(data, hunks) == (wanted, []) and
                    facts.get("Mode", before[:6]) == after[:6]):
                return
    if before != after and after not in ("none", *move["sides"].get(path, {}).values()):
        file.unlink()
        raise RuntimeError(f"Cannot save {path} as text. Take the file of one side unchanged, or delete it")
    result = "as merged" if before == after else after
    file.write_text("\n".join([*head, "Merged: " + before, "Result: " + result]) + "\n")


# What must never go wrong silently


def check_parser_version(repo, target, tree):
    """AFFiNE's number and ours must never mean different things.

    The server stores the number beside the list of files that a document uses,
    and deletes files on the word of a list with its own number.
    """
    if entry(repo, tree, PLUGIN_REFS) == "none":
        return
    numbers = [NUMBER.fullmatch(line) for line in split_lines(content(repo, target, PARSER) or b"")]
    theirs = [int(match[2]) for match in numbers if match]
    text = content(repo, tree, PARSER) or b""
    own, formula = OWN_NUMBER.findall(text), OWN_FORMULA.findall(text)
    if len(theirs) != 1 or theirs[0] >= 1_000_000:
        raise RuntimeError(f"Cannot find AFFiNE's PARSER_VERSION in {PARSER}. If it moved, move our "
                           "number with it and correct PARSER in upgrade.py")
    if own != [b"%d" % theirs[0]] or len(formula) != 1:
        raise RuntimeError(
            f"{PARSER} must contain exactly these two lines, or the server can delete files of plugins:\n"
            f"  const AFFINE_PARSER_VERSION: i32 = {theirs[0]};\n"
            "  const PARSER_VERSION: i32 = PLUGIN_PARSER_VERSION * 1_000_000 + AFFINE_PARSER_VERSION;")


def names_used(repo, target, tree):
    """Constants, and functions named by path, in the Rust lines that the fork adds."""
    diff = git(repo, "diff", "--no-color", "--no-ext-diff", "--no-renames", "-U0", target, tree, "--", RUST)
    added, rust = [], False
    for line in diff.splitlines():
        if line.startswith("+++ "):
            rust = line.endswith(".rs")
        elif rust and line.startswith("+"):
            added.append(line[1:])
    text = "\n".join(added)
    names = set(re.findall(r"\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b", text))
    for path in re.findall(r"\b(?:super|crate)::((?:\w+::)*(?:\w+|\{[^;]*\}))", text):
        names.update(re.findall(r"\w+(?!\w|::)", path))
    return names - {"PARSER_VERSION"}


def definitions(repo, tree, names):
    """Return the text of each constant and function, or the version of the crate it comes from."""
    if not names:
        return {}
    pattern = r"\b(const|static|fn) (" + "|".join(sorted(names)) + r")\b"
    where = ["packages/backend/native", "packages/common/native"]
    rows = git(repo, "grep", "-nE", "-z", pattern, tree, "--", *where, check=False) or ""
    found = {}
    for row in filter(None, rows.splitlines()):
        file, number, line = row.split("\0", 2)
        name = re.search(pattern, line)
        if not file.endswith(".rs") or not name:
            continue
        lines = content(repo, tree, file.split(":", 1)[1]).decode("utf-8", "replace").splitlines()[int(number) - 1:]
        end = lines[0][:len(lines[0]) - len(lines[0].lstrip())] + "}"
        stop = (lambda text: text == end) if name[1] == "fn" else (lambda text: text.endswith(";"))
        last = 0 if name[1] == "fn" and lines[0].endswith((";", "}")) else next(
            (at for at, text in enumerate(lines) if stop(text)), 0)
        body = re.sub(r"^\s*pub(\([^)]*\))? ", "", "\n".join(lines[:last + 1])).strip()
        found.setdefault(name[2], set()).add(body)
    lock = (content(repo, tree, "Cargo.lock") or b"").decode()
    for name in names - set(found):
        if name.isupper():
            uses = git(repo, "grep", "-hoE", rf"use \w+::[^;]*\b{name}\b", tree, "--", *where, check=False) or ""
            for crate in set(re.findall(r"^use (\w+)::", uses, re.M)) - {"super", "crate", "self", "std"}:
                for package, version in re.findall(r'name = "([^"]+)"\nversion = "([^"]+)"', lock):
                    if package.replace("-", "_") == crate:
                        found.setdefault(name, set()).add(f"{name} of the crate {package} {version}")
    return {name: "\n".join(sorted(texts)) for name, texts in found.items()}


def changed_definitions(repo, folders, base, target, tree):
    """Name what AFFiNE changed below our Rust code since a person last looked at it."""
    names = names_used(repo, target, tree)
    old, new = definitions(repo, base, names), definitions(repo, target, names)
    for folder, commit, place in reversed(folders):
        if place == "inside" and (folder / REVIEWED).exists():
            # Code of ours that is newer than this list can use other names.
            then = definitions(repo, commit, names)
            old.update((name, then.get(name, "(gone)"))
                       for name in (folder / REVIEWED).read_text("utf-8").splitlines() if name in names)
    return ["\n    ".join([name, *difference(old[name], new.get(name, "(gone)"))])
            for name in sorted(old) if old[name] != new.get(name, "(gone)")]


# One run


def settle(repo, source, release, target):
    """Merge and do everything that needs no person. Leave the result in the folder."""
    base, commits = fork_series(repo, release)
    print(f"{len(commits)} commits of {release}\nfrom AFFiNE {base}\nto AFFiNE   {target}", flush=True)
    tree, sides, reasons = merge(repo, base, target, release)
    git(repo, "switch", "--detach", target)
    git(repo, "read-tree", "-u", "--reset", tree)
    unsettled = {path: list(reasons.get(path, ())) for path in sides if path != COUNTS}
    if PROJECT in unsettled and reconcile_versions(repo, sides[PROJECT]):
        del unsettled[PROJECT]
    if PARSER in unsettled and content(repo, tree, PARSER) is not None:
        data = raise_parser_version(content(repo, tree, PARSER))
        (repo / PARSER).write_bytes(data)
        if not has_markers(data):
            del unsettled[PARSER]
    renamed = git(repo, "diff", "-M", "--diff-filter=R", "--name-status", "-z", base, target).split("\0")
    move = dict(release=release, base=base, target=target, start=snapshot(repo), sides=sides,
                reasons={path: " ".join(" ".join(texts).split()) for path, texts in reasons.items()},
                renamed=dict(zip(renamed[1::3], renamed[2::3])))
    folders, finished = saved_folders(repo, source, base, target)
    settled, given_up, notes = use_saved(repo, folders, move, unsettled) if target != base else ({}, set(), {})
    ours, theirs = paths(repo, base, release), paths(repo, base, target)
    if COUNTS in ours & theirs and not any(path.startswith(RESOURCES) for path in unsettled):
        # Both sides change these generated percentages whenever they add text.
        (repo / COUNTS).write_text(translation_counts(repo), "utf-8")
    if target != base and (source / SAVED).exists():
        # New decisions travel with the result. Those for the old base are done.
        shutil.rmtree(repo / SAVED, ignore_errors=True)
        shutil.copytree(source / SAVED, repo / SAVED,
                        ignore=lambda _, names: [folder.name for folder in finished if folder.name in names])
    tree = snapshot(repo)
    move.update(tree=tree, unsettled=unsettled, settled=settled, given_up=sorted(given_up),
                notes=notes, commits=commits,
                both=sorted(ours & theirs - set(settled) - set(sides)),
                changed=changed_definitions(repo, folders, base, target, tree) if target != base else [])
    move["gone"] = gone(repo, move, tree)
    return move


def gone(repo, move, tree):
    """Files that the fork changes, but that equal AFFiNE's in the result."""
    left = paths(repo, move["target"], tree)
    return sorted(path for path in paths(repo, move["base"], move["release"])
                  if path != COUNTS and not path.startswith(SAVED) and path not in move["unsettled"]
                  and path not in left and move["renamed"].get(path) not in left)


def intent(repo, move, path):
    """Name the commits of both sides that wrote the conflicting lines, or changed the file."""
    found = conflicts(content(repo, move["start"], path) or b"")
    old_name = {new: old for old, new in move["renamed"].items()}.get(path, path)
    for title, side, name, column in (("AFFiNE", "target", path, 2), ("fork", "release", old_name, 4)):
        span, commits = f"{move['base']}..{move[side]}", set()
        lines = split_lines(content(repo, move[side], name) or b"")
        for conflict in found:
            block = conflict[column]
            places = [at for at in range(len(lines)) if lines[at:at + len(block)] == block] if block else []
            if len(places) == 1:
                rows = git(repo, "blame", "-l", "-s", "-L", f"{places[0] + 1},+{len(block)}", span, "--", name)
                commits.update(row.split()[0] for row in rows.splitlines() if not row.startswith("^"))
        rows = git(repo, "log", "--format=%H %h %s", span, "--", *{path, name}).splitlines()
        rows = [row for row in rows if row[:40] in commits] or rows
        for row in rows[:6]:
            yield f"    {title:6}  {row[41:]}"
        if len(rows) > 6:
            yield f"    {title:6}  and {len(rows) - 6} more"


def describe(repo, move):
    """List everything that a person has to look at."""
    text = []
    for path, reasons in sorted(move["unsettled"].items()):
        places = len(conflicts(content(repo, move["tree"], path) or b""))
        text += [f"  {path}" + (f" ({places} conflict{'s' * (places > 1)})" if places else ""),
                 *("    " + reason for reason in reasons), *intent(repo, move, path)]
    if text:
        text.insert(0, "These files need a decision, because AFFiNE and the fork both changed them:")
    lost = [path for path in move["gone"] if path not in move["given_up"]]
    if lost:
        text += ["Our change to these files is gone. AFFiNE may have the same change now:",
                 *("  " + path for path in lost)]
    if move["changed"]:
        text += ["AFFiNE changed these limits and rules that our Rust code relies on. Is our code still right?",
                 *("  " + change for change in move["changed"])]
    return "\n".join(text), [*sorted(move["unsettled"]), *lost]


def finish(repo, move):
    """Check the settled tree and write it as commits. Return the report."""
    base, target, tree = move["base"], move["target"], move["tree"]
    if target == base and tree != git(repo, "rev-parse", move["release"] + "^{tree}"):
        raise RuntimeError("Replay changed the release tree on its original base")
    check_parser_version(repo, target, tree)
    # The generator ends lines with spaces when a text has several lines, and an
    # empty context line of a patch is one space.
    result = subprocess.run(["git", "diff", "--check", target, tree, "--", ".", ":(exclude)" + GENERATED,
                             ":(exclude)" + PATCHES, ":(exclude)" + SAVED],
                            cwd=repo, text=True, capture_output=True)
    if result.returncode:
        raise RuntimeError(result.stdout.strip() or result.stderr.strip())
    stages = write_layers(repo, base, move["commits"], target, tree)
    settled = [": ".join([path, *move["notes"][path]]) for path in sorted(move["settled"])]
    for title, rows in (("Settled by a saved decision:", settled),
                        ("Changed on both sides and merged by git. Read them too:", move["both"])):
        if rows:
            print(title, *rows, sep="\n  ")
    return dict(release=move["release"], base=base, target=target, tree=tree,
                commits=len(move["commits"]), stages=stages, saved=move["settled"], review=move["both"])


def is_dirty(source):
    # New decisions may still be waiting for a commit.
    rows = git(source, "status", "--porcelain", "--untracked-files=no").splitlines()
    return any(not row[3:].strip('"').startswith(SAVED) for row in rows)


def new_branch(source, branch):
    """Return the ref of a branch that can be made."""
    if not re.fullmatch(r"ext-upgrade-[a-zA-Z0-9._-]+", branch):
        raise RuntimeError("Use a new branch named ext-upgrade-<name>")
    ref = "refs/heads/" + branch
    git(source, "check-ref-format", ref)
    if git(source, "show-ref", "--verify", "--quiet", ref, check=False) is not None:
        raise RuntimeError("Branch already exists; choose a fresh name")
    return ref


def check_result(source, result, target, release):
    """A corrected branch only shows corrections beside what it was made of."""
    base = fork_base(source, result)
    if base != target:
        raise RuntimeError(f"{result} was made for AFFiNE {base}. Beside another one, everything that AFFiNE "
                           f"changed in between would look like a correction. Run this:\n"
                           f"  python3 -B {HOST}upgrade.py {base} --result {result}")
    series = git(source, "rev-list", "--reverse", f"{base}..{result}").split()
    made_of = re.search(r"^The host layer of ([0-9a-f]{40}),", git(source, "log", "-1", "--format=%b", series[0]), re.M)
    if not made_of:
        raise RuntimeError(f"{result} was not made by this command")
    newer = sorted(path for path in paths(source, made_of[1], release) if not path.startswith(SAVED))
    if newer:
        raise RuntimeError(f"The fork has changed since {result} was made, and would lose this:\n  "
                           + "\n  ".join(newer) + "\nMake a new branch and repeat the corrections there:\n"
                           f"  git cherry-pick {series[2][:10]}..{result}")


def rehearse(source, target, branch=None, allow_divergent=False, look=False, result=None, note=None, drop=(),
             expected=None):
    """Move onto target, or onto the release's own upstream base if it is None."""
    release = git(source, "rev-parse", "HEAD")
    if is_dirty(source):
        raise RuntimeError("Commit or stash tracked changes before rehearsing")
    ref = new_branch(source, branch) if branch else None
    repo, keep = Path(tempfile.mkdtemp(prefix="affine-upgrade-")), False
    try:
        git(source, "clone", "--shared", "--no-checkout", str(source), str(repo))
        if expected:
            with open(repo / ".git/objects/info/alternates", "a") as alternates:
                alternates.write(f"{expected[0] / '.git/objects'}\n")
        base, _ = fork_series(repo, release)
        pinned = base if target is None else resolve(repo, target)
        if not allow_divergent and not is_ancestor(repo, base, pinned):
            raise RuntimeError("Target is not a descendant of the current upstream base")
        if result:
            if pinned == base:
                raise RuntimeError("Nothing moves here. Commit the corrections to the fork itself")
            check_result(source, result, pinned, release)
        move = settle(repo, source, release, pinned)
        move.update(source=str(source), branch=branch, allow_divergent=allow_divergent)
        if result:
            # The branch takes the place of the folder that a person edits. Nobody
            # has seen what changed below our Rust code yet.
            git(repo, "read-tree", "-u", "--reset", git(source, "rev-parse", result + "^{tree}"))
            move["changed"] = []
            (repo / ".git" / STATE).write_text(json.dumps(move))
            try:
                return go_on(source, repo, drop, note)
            except NeedsPerson:
                keep = True
                raise
        text, files = describe(repo, move)
        if look:
            print(text or "Nothing needs a decision.")
            return dict(release=release, base=base, target=pinned, open=files, saved=move["settled"],
                        review=move["both"], constants=len(move["changed"]))
        if text:
            keep = True
            (repo / ".git" / STATE).write_text(json.dumps(move))
            raise NeedsPerson(f"""{text}

The merged files are in this folder, which is kept:
  {repo}
1. Open each file of the first list there. A conflict looks like this:
     <<<<<<< AFFiNE    AFFiNE's new text
     ||||||| before    the text that both started from
     =======           our text
     >>>>>>> fork
   Write the text that does what both sides want, and remove the four marker lines.
   To decide on another file, change it in the same way. Name a new file with git add.
2. Run this. It saves the decisions in {SAVED} and finishes the move:
     python3 -B {HOST}upgrade.py --continue {repo}
   Name each file of ours that is no longer needed: --drop <file>
   Explain the decisions for the next person: --note "<text>\"""", files)
        report = finish(repo, move)
        if expected:
            other = {path for path in paths(repo, expected[1], move["tree"])
                     if path != COUNTS and not path.startswith(SAVED)}
            if other:
                raise RuntimeError("The saved decisions lead to other files: " + ", ".join(sorted(other)))
        if branch:
            candidate = git(repo, "rev-parse", "HEAD")
            git(source, "fetch", "--no-tags", "--no-write-fetch-head", str(repo), "HEAD")
            if git(source, "rev-parse", "HEAD") != release or is_dirty(source):
                raise RuntimeError("Source changed during rehearsal")
            git(source, "update-ref", ref, candidate, "0" * 40)
            report.update(branch=branch, candidate=candidate)
        return report
    finally:
        if not keep:
            shutil.rmtree(repo, ignore_errors=True)


def remember(repo, source, move, final, drop, note):
    """Save how the final tree differs from what the tool does by itself."""
    marked = [path for path in {*move["unsettled"], *paths(repo, move["tree"], final)}
              if has_markers(content(repo, final, path)) and not path.startswith(SAVED)]
    if marked:
        raise RuntimeError("These files still have conflict markers:\n  " + "\n  ".join(sorted(marked)))
    check_parser_version(repo, move["target"], final)
    decided = {path for path in {*move["unsettled"], *paths(repo, move["tree"], final)}
               if path != COUNTS and not path.startswith(SAVED)}
    given_up = set(gone(repo, {**move, "unsettled": {}}, final))
    unnamed = given_up - set(drop) - set(move["given_up"])
    if unnamed:
        raise RuntimeError("Our change to these files would be lost. If that is right, add for each of them "
                           "--drop <file>:\n  " + "\n  ".join(sorted(unnamed)))
    if set(drop) - given_up:
        raise RuntimeError("Our change to these files is still there: " + ", ".join(sorted(set(drop) - given_up)))
    folders, _ = saved_folders(repo, source, move["base"], move["target"])
    changed = changed_definitions(repo, folders, move["base"], move["target"], final)
    unseen = [change for change in changed if change not in move["changed"]]
    if unseen:
        move["changed"] += unseen
        (repo / ".git" / STATE).write_text(json.dumps(move))
        raise NeedsPerson("AFFiNE changed these limits and rules that our Rust code relies on:\n  "
                          + "\n  ".join(unseen) + "\nIf our code is still right, run this, with --drop and --note "
                          f"as before:\n  python3 -B {HOST}upgrade.py --continue {repo}", [])
    folder = source / SAVED / move["target"][:10]
    for path in sorted(decided | set(drop)):
        save(repo, folder, move, final, path, path in given_up, note)
        # This decision takes the place of those that belong to no history of this AFFiNE.
        for other, _, place in folders:
            if place == "apart":
                (other / (path + ".patch")).unlink(missing_ok=True)
    if changed:
        folder.mkdir(parents=True, exist_ok=True)
        file = folder / REVIEWED
        before = file.read_text("utf-8") if file.exists() else (
            "AFFiNE changed these since the last move. Our Rust code was checked against them.\n\n")
        file.write_text(before + "\n".join(changed) + "\n", "utf-8")
    print("Saved in", folder)


def go_on(source, repo, drop, note, branch=None):
    """Save what a person decided in the kept folder, then run again with it."""
    if not (repo / ".git" / STATE).is_file():
        raise RuntimeError(f"{repo} was not left by this command")
    move = json.loads((repo / ".git" / STATE).read_text())
    move["branch"] = branch or move["branch"]
    if move["branch"]:
        new_branch(source, move["branch"])
    unknown = git(repo, "ls-files", "--others")
    if unknown:
        raise RuntimeError("Git does not know these files. Add those that belong to the result with\n"
                           f"  git -C {repo} add -f <file>\nand delete the others:\n{unknown}")
    git(repo, "add", "-u")
    final = git(repo, "write-tree")
    remember(repo, source, move, final, drop, note)
    # The fork may have new commits since then. Then the results differ.
    same = git(source, "rev-parse", "HEAD") == move["release"]
    report = rehearse(source, move["target"], move["branch"], move["allow_divergent"],
                      expected=(repo, final) if same else None)
    shutil.rmtree(repo)
    return report


def annotate(message):
    """GitHub shows its log only to people who are signed in, but an annotation to everyone."""
    if os.environ.get("GITHUB_ACTIONS"):
        text = message.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
        print("::error title=Moving to a new AFFiNE::" + text, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    choice = parser.add_mutually_exclusive_group()
    choice.add_argument("target", nargs="?",
                        help="Upstream branch, refs/tags/<name>, or full commit ID. The default is canary")
    choice.add_argument("--current-base", action="store_true",
                        help="Check the release on the upstream commit it already uses")
    choice.add_argument("--continue", dest="folder", type=Path, metavar="FOLDER",
                        help="Save the decisions made in the kept folder and finish")
    parser.add_argument("--look", action="store_true", help="Only list what needs a decision, keep nothing")
    parser.add_argument("--branch", help="Save a new local ext-upgrade-* branch for the checks")
    parser.add_argument("--result", metavar="BRANCH",
                        help="Save how this corrected branch differs, so that later runs do the same")
    parser.add_argument("--drop", action="append", default=[], metavar="FILE",
                        help="With --continue or --result: our change to this file is no longer needed")
    parser.add_argument("--note", help="With --continue or --result: why it was decided like this")
    parser.add_argument("--allow-divergent", action="store_true",
                        help="Permit a historical or unrelated upstream rehearsal")
    args = parser.parse_args()
    for option, allowed in (("drop", args.folder or args.result), ("note", args.folder or args.result),
                            ("branch", not args.look), ("look", not args.folder and not args.result),
                            ("result", not args.folder and not args.current_base),
                            ("allow_divergent", not args.folder)):
        if getattr(args, option) and not allowed:
            parser.error(f"--{option.replace('_', '-')} has no meaning together with the other options")
    try:
        if args.folder:
            done = go_on(ROOT, args.folder.resolve(), args.drop, args.note, args.branch)
        else:
            target = args.target or (fork_base(ROOT, args.result) if args.result else "canary")
            done = rehearse(ROOT, None if args.current_base else target, args.branch,
                            args.allow_divergent, args.look, args.result, args.note, args.drop)
        print(json.dumps(done))
    except NeedsPerson as stop:
        annotate(f"A person has to decide on {len(stop.files)} file(s):\n" + "\n".join(stop.files)
                 if stop.files else "AFFiNE changed limits that our Rust code relies on")
        print(stop)
        parser.exit(1, "Upgrade stopped: a person has to decide\n")
    except (RuntimeError, subprocess.TimeoutExpired) as error:
        annotate(str(error))
        parser.exit(1, f"Upgrade stopped: {error}\n")
