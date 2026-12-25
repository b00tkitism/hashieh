"""Move the fork onto a newer AFFiNE in a separate folder. Never switch, push or deploy.

The fork's whole change is merged once, so each file conflicts at most once,
and is then written as three commits: host, seams, distribution. The published
commits stay as they are. What a person decides is saved in upgrades/ and used
by every later run. See tools/extensions/README.md.
"""

import argparse
import base64
from collections import Counter
import difflib
import functools
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import zlib


ROOT = Path(__file__).resolve().parents[3]
UPSTREAM = "https://github.com/toeverything/AFFiNE.git"
HOST = "packages/frontend/plugin-host/"
SAVED = HOST + "upgrades/"
LIMITS = "limits.json"
WORKSPACE = {"yarn.lock", "tools/utils/src/workspace.gen.ts"}
PROJECT = "packages/frontend/apps/ios/App/App.xcodeproj/project.pbxproj"
RESOURCES = "packages/frontend/i18n/src/resources/"
COUNTS = "packages/frontend/i18n/src/i18n-completenesses.json"
STAGES = {"host": None, "seams": "seams", "distribution": "shift"}
SHA = re.compile("[0-9a-f]{40}")
RUST = "packages/backend/native/src/"
PLUGIN_REFS = RUST + "runtime/plugin_blob_refs.rs"
# The marks around a saved decision are longer, because git's can stand inside them.
LONG = 19
MARKERS = re.compile(rb"^(?:(?:<{7}|\|{7}|>{7}) (?:AFFiNE|before|fork)|"
                     rb"(?:<{19}|\|{19}|>{19}) (?:now|then|decided)|={19})\r?$", re.M)
EMPTY = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
STATE, WORK = "affine-upgrade.json", ".git/saved"
HOW_TO_DECIDE = """The merged files are in this folder, which is kept:
  {}
1. Correct each file of the first list there. Between <<<<<<< AFFiNE and >>>>>>> fork stand AFFiNE's
   new text, the text before, and ours. Write what does both, and remove the marker lines.
   You can change other files too. Name a new one with git add.
2. This saves the decisions in upgrades/ and finishes the move:
     {}
   Add --drop <file> for each file of ours that is no longer needed. It becomes AFFiNE's file.
   Explain the decisions for the next person: --note "<text>\""""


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
        input=stdin.encode("utf-8", "surrogateescape") if isinstance(stdin, str) else stdin,
    )
    out, error = (data.decode("utf-8", "surrogateescape") for data in (result.stdout, result.stderr))
    if result.returncode not in ok:
        if check:
            raise RuntimeError(error.strip() or out.strip() or f"{args[0]} failed: {result.returncode}")
        return None
    return result.stdout if raw else out.rstrip("\n")


def resolve(repo, target):
    """Return the commit ID of a branch, a tag or a commit of AFFiNE."""
    if not SHA.fullmatch(target) or git(repo, "cat-file", "-e", target, check=False) is None:
        ref = target if SHA.fullmatch(target) or target.startswith("refs/tags/") else "refs/heads/" + target
        git(repo, "fetch", "--no-tags", UPSTREAM, ref)
        target = "FETCH_HEAD"
    return git(repo, "rev-parse", "--verify", target + "^{commit}")


def paths(repo, before, after):
    """Return the files that differ. Saved decisions are never a change of the fork."""
    names = git(repo, "diff", "--no-renames", "--name-only", "-z", before, after).split("\0")
    return {name for name in names if name and not name.startswith(SAVED)}


@functools.lru_cache(maxsize=16)
def files(repo, tree):
    """Return {path: "<mode> <blob>"} of a tree, given by its ID."""
    rows = git(repo, "ls-tree", "-r", "-z", tree).split("\0")
    return {path: " ".join(row.split()[::2]) for row, path in (row.split("\t", 1) for row in rows if row)}


def entry(repo, tree, path):
    return files(repo, tree).get(path, "none")


def text_of(repo, found):
    """Return the bytes of an ordinary file, or None."""
    return git(repo, "cat-file", "blob", found.split()[1], raw=True) if found.startswith("100") else None


def content(repo, tree, path):
    return text_of(repo, entry(repo, tree, path))


def store(repo, data):
    return git(repo, "hash-object", "-w", "--stdin", stdin=data)


def edit(repo, tree, changes):
    """Return the ID of the tree with these {path: "<mode> <blob>" or "none"}."""
    git(repo, "read-tree", tree)
    gone = "0 " + "0" * 40
    git(repo, "update-index", "--replace", "-z", "--index-info", stdin="".join(
        f"{gone if found == 'none' else found}\t{path}\0" for path, found in changes.items()))
    return git(repo, "write-tree")


def is_ancestor(repo, old, new):
    return git(repo, "merge-base", "--is-ancestor", old, new, check=False) is not None


def command(*words):
    return " ".join(["python3 -B", HOST + "upgrade.py", *map(str, words)])


# The fork's own history


def fork_base(repo, release):
    """Return AFFiNE's commit below the fork: the parent of the one commit that added the host."""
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
    if [row[1:] for row in commits] != [[parent] for parent in [base, *(row[0] for row in commits[:-1])]]:
        raise RuntimeError("Expected linear history above the upstream base")
    if len(commits) < len(STAGES):
        raise RuntimeError("Expected commits in this order: host, seams, distribution")
    for (stage, test), (commit, parent) in zip(STAGES.items(), commits):
        changed = paths(repo, parent, commit)
        own = {name for name in changed if name.startswith(HOST)}
        if not (own == {f"{HOST}test/{test}.test.mjs"} if test else
                HOST + "package.json" in own and changed - own <= WORKSPACE):
            raise RuntimeError(f"Unexpected {stage} boundary in {commit}")
    return base, commits


def write_layers(repo, base, commits, target, tree):
    """Write the merged tree as one commit for each layer. Every file has one layer."""
    release = commits[-1][0]
    _, seams, distribution = [paths(repo, parent, commit) for commit, parent in commits[:3]]
    tests = {f"{HOST}test/{test}.test.mjs": stage for stage, test in STAGES.items()}

    def layer(path):
        if path in tests or path.startswith(HOST) or path in WORKSPACE:
            return tests.get(path, "host")
        # Fixes after the first three commits can add files that none of them has.
        shipping = path in distribution or path.startswith((".github/", "tools/extensions/"))
        return "distribution" if shipping and path not in seams else "seams"

    changed = {path: entry(repo, tree, path) for path in sorted({*files(repo, tree), *files(repo, target)})
               if entry(repo, tree, path) != entry(repo, target, path)}
    authors = git(repo, "log", "--format=%(trailers:key=Co-Authored-By)", base + ".." + release)
    trailers = "\n".join(sorted(set(filter(None, authors.splitlines()))))
    date = git(repo, "log", "-1", "--format=%cI", release)
    head, stages = target, []
    for stage, (commit, _) in zip(STAGES, commits):
        own = {path: found for path, found in changed.items() if layer(path) == stage}
        if not own:
            raise RuntimeError(f"Nothing is left of the {stage} layer")
        message = (git(repo, "log", "-1", "--format=%s", commit) + f"\n\nThe {stage} layer of {release}, "
                   f"which has {len(commits)} commits on\nAFFiNE {base}. Moved to\nAFFiNE {target},\n"
                   f"as tree {tree}.\n\n{trailers}\n")
        # A fixed date gives the same commit on every machine.
        head = git(repo, "commit-tree", edit(repo, head, own), "-p", head, stdin=message, date=date)
        stages.append(dict(stage=stage, commit=head, files=len(own)))
    if git(repo, "rev-parse", head + "^{tree}") != tree:
        raise RuntimeError("The three layers do not add up to the merged tree")
    git(repo, "update-ref", "--no-deref", "HEAD", head)
    return stages


# Conflicts that need no person


def merge(repo, base, target, release):
    """Merge the whole fork. Return the tree, the conflicting files, and git's reasons if more than text conflicts."""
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
        if kind.startswith("CONFLICT") and kind not in ("CONFLICT (contents)", "CONFLICT (add/add)"):
            for path in fields[at + 1:at + count + 1]:
                reasons.setdefault(path, []).append(" ".join(text.split()))
        at += count + 3
    return fields[0], sides, reasons


def merge_settings(repo, sides):
    """Join AFFiNE's versions and our branding, which stand on neighbouring lines, if no line changed on both sides."""
    if len(sides) != 3 or len({side.split()[0] for side in sides.values()}) != 1:
        return None
    old, new, ours = (text_of(repo, sides[stage]).splitlines(keepends=True) for stage in (1, 2, 3))
    if not len(old) == len(new) == len(ours) or any(len({*row}) == 3 for row in zip(old, new, ours)):
        return None
    return b"".join(theirs if own == before else own for before, theirs, own in zip(old, new, ours))


def conflict(size):
    """Match a conflict with marks of this size, and in it the text now, the one before and the decided one."""
    return re.compile(rb"^<{%d} .*\n((?:.*\n)*?)\|{%d} .*\n((?:.*\n)*?)={%d}\r?\n((?:.*\n)*?)>{%d} .*\n?" % (
        (size,) * 4), re.M)


def has_markers(data):
    return bool(MARKERS.search(data or b""))


NUMBER = re.compile(rb".*\bconst PARSER_VERSION: i32 = (\d+);\n")
OWN_NUMBER = re.compile(rb"const AFFINE_PARSER_VERSION: i32 = (\d+);")
OWN_FORMULA = re.compile(rb"\bconst PARSER_VERSION: i32 = PLUGIN_PARSER_VERSION \* 1_000_000 \+ AFFINE_PARSER_VERSION;")


def translation_counts(repo, tree="HEAD^{tree}"):
    """Match the percentages written by packages/frontend/i18n/build.ts."""
    keys = {path[len(RESOURCES):-len(".json")]: set(json.loads(content(repo, tree, path)))
            for path in files(repo, tree) if path.startswith(RESOURCES) and path.endswith(".json")}
    counts = {}
    for language in keys:
        parent, _, variant = language.partition("-")
        own = keys[language] | (keys.get(parent, set()) if variant else set())
        # The generator rounds this same floating-point expression.
        counts[language] = min(math.ceil(len(own) / len(keys["en"]) * 100), 100)
    return json.dumps(dict(sorted(counts.items(), key=lambda row: row[0] + ".json")), indent=2) + "\n"


# Saved decisions: upgrades/<AFFiNE commit>/<path of the file>.patch
#
# Each holds the whole file that the person started from, and the patch to the
# file that was decided on. There is one rule for using it, and for everything
# else that a person changed: git joins it with the file as it is now. If that is
# not certain to be right, the person is asked.


CLASH = "the same lines have changed since. All versions stand between the marks <<< now, ||| then and >>> decided"
WHOLE = "the file was deleted, replaced or changed its kind, so nothing was done. This was decided:"
MOVED = "after the merge, it is not the same lines below the same headings. Is it in the right place?"
OTHER = "it is in the file, but the conflict is not the same as then. Is it still right?"
AFTER = "it is not in the file, because another one already clashes. This was decided:"
ELSEWHERE = "it is for a later AFFiNE, or another decision has replaced it. Is it right here too?"
# A heading counts up to its first bracket, with a text that follows it, as in: test('a name'
HEADING = re.compile(r"""(?:pub(?:\([^)]*\))? )?[^(]*(?:\(\s*(["'`]).*?\1)?""")


def counted(data):
    """Count the lines of a text, each together with the lines above it that are indented less."""
    found, above = Counter(), []
    for line in data.decode("utf-8", "surrogateescape").split("\n"):
        text = line.strip()
        if text and not MARKERS.match(line.encode("utf-8", "surrogateescape")):
            depth, closes = len(line) - len(line.lstrip()), text[0] in ")]}"
            while above and above[-1][0] >= depth + closes:
                above.pop()
            found[*(name for _, name in above), text] += 1
            if not closes:
                above.append((depth, HEADING.match(text)[0].strip()))
    return found


def misplaced(repo, old, ours, now, merged, marks=7):
    """Compare our change before and after a merge: the same lines, below the same headings. Return what differs."""
    texts = [text_of(repo, side) for side in (old, ours, now, merged)]
    if any(b"\0" in text for text in texts):
        return []
    # Where the merge left a conflict, the change is what our side has beside the old one.
    sides = [conflict(marks).sub(side, texts[3]) for side in (rb"\1", rb"\2", rb"\3")]
    before, after, here, theirs, then, mine = map(counted, texts[:3] + sides)
    rows = []
    for row in {**before, **after, **here, **theirs, **mine}:
        want, got = after[row] - before[row], theirs[row] - here[row] + mine[row] - then[row]
        # AFFiNE can have done the same.
        if want != got and not (want and mine[row] == after[row]):
            *above, line = row
            rows += [f"{side} {'-+'[count > 0]} {line}   in: {' > '.join(above) or 'the file itself'}"
                     for side, count in (("before", want), ("after ", got)) if count]
    return rows[:12] + [f"and {len(rows) - 12} more"] * (len(rows) > 12)


def places(repo, now, merged):
    """Name the classes and methods of a file that differ, and say how many of them have the same name."""
    sides = [counted(text_of(repo, side) or b"") for side in (now, merged)]
    names, same = {row[:-1][:2]: 0 for row in {**sides[1], **sides[0]} if sides[0][row] != sides[1][row]}, Counter()
    for (*above, line), count in sides[1].items():
        same[*above, HEADING.match(line)[0].strip()] += count
    # A comment or a bracket is no name.
    many = lambda row: same[row] > 1 and row[-1][:1].isalpha()
    return "; ".join((" > ".join(row) or "the file itself") + f" ({same[row]} of this name)" * many(row)
                     for row in names)


def join(repo, now, old, decided):
    """Do to the file as it is now what was done to the old one.

    Return it as "<mode> <blob>" or "none", and the reason if a person has to look at it.
    """
    if now == old:
        return decided, None
    if decided in (now, old):
        return now, None
    if not all(side.startswith("100") for side in (now, old, decided)):
        return now, WHOLE
    modes = [side.split()[0] for side in (now, old, decided)]
    if len(set(modes)) == 3:
        return now, WHOLE
    with tempfile.TemporaryDirectory() as folder:
        names = [Path(folder, name) for name in ("now", "then", "decided")]
        for name, side in zip(names, (now, old, decided)):
            name.write_bytes(text_of(repo, side))
        # Git returns the number of clashes, or 255 for a file that is not text.
        merged = git(repo, "merge-file", "-p", "--zdiff3", f"--marker-size={LONG}", "-L", "now", "-L", "then",
                     "-L", "decided", *map(str, names), ok=range(128), check=False, raw=True)
    if merged is None:
        return now, WHOLE
    found = f"{modes[2] if modes[0] == modes[1] else modes[0]} {store(repo, merged)}"
    wrong = "\n      ".join([MOVED, *rows]) if (rows := misplaced(repo, old, decided, now, found, LONG)) else None
    if re.search(rb"^<{19} now\r?$", merged, re.M):
        return found, CLASH + (". Another part of it is in the file: " + wrong if wrong else "")
    # What git's merge of the two sides left open has to be the same question.
    questions = [conflict(7).findall(text_of(repo, side)) for side in (now, old)]
    if found != now and questions[0] != questions[1]:
        return found, OTHER
    return found, wrong


def difference(old, new):
    rows = list(difflib.unified_diff(old.splitlines(), new.splitlines(), n=1, lineterm=""))[2:]
    return [row for row in rows if not row.startswith("@@")]


def shown(repo, old, new):
    """Describe a change of a file for a person."""
    if new == "none" or old == new:
        return ["(delete it)" if new == "none" else "(keep it as it is)"]
    sides = [text_of(repo, side) or b"" for side in (old, new)]
    if any(b"\0" in side for side in sides):
        return ["(another file that is not text)"]
    mode = [f"(file mode {new.split()[0]})"] * (old.split()[0] != new.split()[0] and old != "none")
    return mode + difference(*(side.decode("utf-8", "replace") for side in sides))


def read_saved(repo, folder, base, target):
    """Return {path: [decision, …]} for each decision that the fork does not contain yet."""
    found, now = {}, int(git(repo, "log", "-1", "--format=%ct", target))
    for file in sorted(folder.rglob("*.patch")):
        name, _, path = file.relative_to(folder).as_posix()[:-len(".patch")].partition("/")
        text = file.read_bytes().decode("utf-8", "surrogateescape")
        try:
            # The note is a JSON string, so nothing in it can mean anything.
            facts, end = json.JSONDecoder().raw_decode(text)
            old = "none"
            if facts["start"]:
                mode, data = facts["start"]
                old = f"{mode} {store(repo, zlib.decompress(base64.b85decode(data)))}"
            tree = edit(repo, EMPTY, {path: old})
            if text[end:].strip():
                git(repo, "apply", "--cached", "--whitespace=nowarn", stdin=text[end + 1:])
                tree = git(repo, "write-tree")
            if files(repo, tree) != {key: found for key, found in {path: facts["decided"]}.items() if found != "none"}:
                raise ValueError("the patch does not lead to the file that was decided on")
            affine = facts["affine"]
            older, later = is_ancestor(repo, affine, target), is_ancestor(repo, target, affine) and affine != target
            if git(repo, "cat-file", "-e", affine, check=False) is None:
                # AFFiNE has rewritten its history. Then the date says which version is the later one.
                older, later = facts["time"] <= now, facts["time"] > now
            if not is_ancestor(repo, affine, base):
                found.setdefault(path, []).append(dict(
                    facts, name=name, file=file, old=old, older=older, later=later,
                    digest=hashlib.sha256(text.encode("utf-8", "surrogateescape")).hexdigest()))
        except (ValueError, KeyError, TypeError, zlib.error, RuntimeError) as error:
            raise RuntimeError(f"{file} is damaged: {error}\nRestore it with git, or delete it to be asked again. "
                               "Then run the same command again") from error
    return found


def use_saved(repo, move):
    """Join every saved decision with the merged files. Add the tree and what is asked, settled or given up."""
    changes, asked = {}, {path: list(reasons) for path, reasons in move["conflicts"].items()}
    settled, given_up, again, notes = {}, set(), {}, {}
    for path, rows in sorted(move["saved"].items()):
        now, theirs = entry(repo, move["start"], path), entry(repo, move["target"], path)
        whole, renamed = move["whole"].get(path), move["renamed"].get(path)
        if renamed:
            notes[path] = ["AFFiNE moved it to " + renamed]
        elif any(row["theirs"] != theirs for row in rows):
            notes[path] = ["AFFiNE deleted it" if theirs == "none" else "AFFiNE has changed it since. Read it too"]
        used, problems, clash = [], [], False
        # Each AFFiNE has its own decision. One for a later AFFiNE only counts if there is none, and with a question.
        own = any(row["affine"] == move["target"] for row in rows)
        if own and (names := [row["name"] for row in rows if row["later"]]):
            notes[path] = notes.get(path, []) + ["What was decided for a later AFFiNE is not used: " + ", ".join(names)]
        # Our change is not given up if the file with the new name has it.
        moved = {row["affine"] for row in move["saved"].get(renamed, ()) if row["decided"] != row["theirs"]}
        rows = [row for row in rows if not (own and row["later"])
                and not (row["dropped"] and (path not in move["ours"].values() or row["affine"] in moved))
                and not any(row["digest"] in other["seen"] for other in rows if other["older"])]
        same = [row for row in rows if (row["old"], row["whole"]) == (now, whole) and not row["later"]
                and not (row["dropped"] and row["decided"] != theirs)]
        exact = next((row for row in same if row["affine"] == move["target"]
                      or not any(row["digest"] in other["seen"] for other in same)), None)
        if exact:
            now, used = exact["decided"], [exact["name"]]
            # The person saw the other ones when this was decided.
            rows = [row for row in rows if row is not exact and row["digest"] not in exact["seen"]]
            given_up |= {path} if exact["dropped"] else set()
        dropped = [row for row in rows if row["dropped"]]
        if dropped:
            # Whether our change is still not needed is one question for the whole file.
            note = dropped[-1]["note"]
            again[path] = (f": given up for AFFiNE {dropped[-1]['name']}, which has changed since"
                           + f" ({note})" * bool(note))
            now, rows = theirs, []
        for row in rows:
            found, problem = (now, AFTER) if clash else join(repo, now, row["old"], row["decided"])
            if not problem and row["whole"] != whole and (whole or found != now):
                problem = OTHER
            if not problem and found != now and (row["later"] or any(
                    {row["digest"], *row["was"]} & {*other["seen"]} for other in rows)):
                problem = ELSEWHERE
            clash |= problem == CLASH
            if problem:
                problems.append("\n      ".join([
                    f"decided for AFFiNE {row['name']}" + f" ({row['note']})" * bool(row["note"]) + ": " + problem,
                    *(shown(repo, row["old"], row["decided"]) if problem != CLASH else ())]))
            elif found != now:
                used.append(row["name"])
            now = found
        changes[path] = now
        if problems or not dropped and (has_markers(text_of(repo, now)) or whole and not exact):
            asked[path] = asked.get(path, []) + notes.get(path, []) + problems
        else:
            asked.pop(path, None)
            if used:
                settled[path] = ", ".join(used)
    # What was given up does not come back with a new name of the file.
    changes.update({new: entry(repo, move["target"], new) for old, new in move["renamed"].items() if old in again})
    move.update(tree=edit(repo, move["start"], changes), asked=asked, settled=settled, given_up=given_up,
                again=again, notes=notes)


# What must never go wrong silently


def wrong_numbers(repo, target, tree):
    """AFFiNE's number and ours must never mean different things. Return what is wrong for a file.

    The server stores the number beside the list of files that a document uses,
    and deletes files on the word of a list with its own number.
    """
    if entry(repo, tree, PLUGIN_REFS) == "none":
        return {}
    rows = [git(repo, "grep", "-E", "PARSER_VERSION: i32 =", place, "--", RUST, check=False) or ""
            for place in (target, tree)]
    theirs, own = ([row.split(":", 2)[1:] for row in side.splitlines()] for side in rows)
    numbers = [int(match[1]) for _, line in theirs if (match := NUMBER.fullmatch(line.encode() + b"\n"))]
    formulas = [path for path, line in own if OWN_FORMULA.search(line.encode())]
    path = formulas[0] if formulas else PLUGIN_REFS
    if len(numbers) != 1 or numbers[0] >= 1_000_000:
        return {path: f"AFFiNE has {len(numbers)} lines with a PARSER_VERSION, not one below a million. Correct NUMBER "
                      "in upgrade.py and commit that on the release branch"}
    ours = [int(match[1]) for _, line in own if (match := OWN_NUMBER.search(line.encode()))]
    if len(formulas) != 1 or ours != numbers:
        return {path: "our Rust code must contain exactly these two lines, or the server can delete files of plugins:\n"
                      f"      const AFFINE_PARSER_VERSION: i32 = {numbers[0]};\n"
                      "      const PARSER_VERSION: i32 = PLUGIN_PARSER_VERSION * 1_000_000 + AFFINE_PARSER_VERSION;"}
    return {}


def bad_lines(repo, target, tree):
    """Return git's complaint about a conflict marker that is left, for each file. White space is no fault."""
    spaces = "core.whitespace=-blank-at-eol,-blank-at-eof,-space-before-tab"
    rows = git(repo, "-c", "core.quotePath=false", "-c", spaces, "--no-literal-pathspecs", "diff", "--check",
               target, tree, "--", ".", ":(exclude)" + SAVED, ok=(0, 2))
    return {path: "line " + text for path, text in re.findall(r"^(.+?):(\d+: .+)$", rows, re.M)}


def names_used(repo, target, tree):
    """Constants, and functions named by path, in the Rust lines that the fork adds."""
    diff = git(repo, "diff", "--no-color", "--no-ext-diff", "--no-renames", "-U0", target, tree, "--", RUST)
    files_ = [file for file in re.split(r"^diff --git ", diff, flags=re.M) if re.match(r".*\.rs$", file, re.M)]
    text = "\n".join(re.findall(r"^\+(?!\+\+ )(.*)$", "\n".join(files_), re.M))
    names = set(re.findall(r"\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b", text))
    for path in re.findall(r"\b(?:super|crate)::((?:\w+::)*(?:\w+|\{[^;]*\}))", text):
        names.update(re.findall(r"\w+(?!\w|::)", path))
    return names - {"PARSER_VERSION"}


def definitions(repo, tree, names):
    """Return the text of each constant and function, or the version of the crate it comes from."""
    found, any_ = {}, "|".join(sorted(names)) or "-"
    where = ["packages/backend/native", "packages/common/native"]
    rows = git(repo, "grep", "-lwE", f"(const|static|fn) ({any_})", tree, "--", *where, check=False) or ""
    for file in rows.splitlines():
        if file.endswith(".rs"):
            text = content(repo, tree, file.split(":", 1)[1]).decode("utf-8", "replace")
            # A constant ends with a semicolon, a function with a bracket as far left as it began.
            for _, body, *name in re.findall(
                    rf"^([ \t]*)(?:pub(?:\([^)\n]*\))? )?((?:(?:const|static) ({any_})\b.*?;$)|"
                    rf"(?:\w+ )*fn ({any_})\b(?:[^\n]*[;}}]$|.*?^\1\}}$))", text, re.M | re.S):
                found.setdefault("".join(name), set()).add(body.strip())
    lock = (content(repo, tree, "Cargo.lock") or b"").decode()
    for name in filter(str.isupper, names - set(found)):
        uses = git(repo, "grep", "-hoE", rf"use \w+::[^;]*\b{name}\b", tree, "--", *where, check=False) or ""
        for crate in set(re.findall(r"^use (\w+)::", uses, re.M)):
            for package, version in re.findall(r'name = "([^"]+)"\nversion = "([^"]+)"', lock):
                if package.replace("-", "_") == crate:
                    found.setdefault(name, set()).add(f"{name} of the crate {package} {version}")
    return {name: "\n".join(sorted(texts)) for name, texts in found.items()}


def changed_limits(repo, seen, base, target, tree):
    """Return {name: (what AFFiNE changed below our Rust code, its text now)} since a person last looked at it."""
    names = names_used(repo, target, tree)
    old, new = definitions(repo, base, names), definitions(repo, target, names)
    old.update((name, text) for name, text in seen.items() if name in names)
    return {name: ("\n    ".join([name, *difference(old[name], new.get(name, "(gone)"))]), new.get(name, "(gone)"))
            for name in sorted(old) if old[name] != new.get(name, "(gone)")}


def gone(repo, move, tree):
    """Files that the fork changes, but that equal AFFiNE's in the result."""
    left = paths(repo, move["target"], tree)
    return {path for path in paths(repo, move["base"], move["release"])
            if path != COUNTS and path not in left and move["renamed"].get(path) not in left}


# One run


def settle(repo, source, release, target):
    """Merge, do everything that needs no person, and use what is saved."""
    base, commits = fork_series(repo, release)
    print(f"{len(commits)} commits of {release}\nfrom AFFiNE {base}\nto AFFiNE   {target}", flush=True)
    tree, sides, reasons = merge(repo, base, target, release)
    conflicting = set(sides) - {COUNTS}
    # On its own base, the fork contains every decision. Nobody shall edit the saved ones in the kept folder.
    changes = {path: "none" for path in files(repo, tree) if path.startswith(SAVED) and target != base}
    if PROJECT in conflicting and (data := merge_settings(repo, sides[PROJECT])):
        changes[PROJECT] = "100644 " + store(repo, data)
    start = edit(repo, tree, changes)
    conflicting -= {path for path in changes if path not in reasons and not has_markers(content(repo, start, path))}
    rows = git(repo, "diff", "-M", "-l0", "--diff-filter=R", "--name-status", "-z", base, target).split("\0")
    renamed = dict(zip(rows[1::3], rows[2::3]))
    ours = {renamed.get(path, path): path for path in paths(repo, base, release) - {COUNTS}}
    for name in (paths(repo, target, start) | set(ours)) - {COUNTS}:
        path = ours.get(name, name)
        found = [entry(repo, *at) for at in ((base, path), (release, path), (target, name), (start, name))]
        rows = ["the fork never changed this file"] if name not in ours and name not in conflicting else []
        if found[0] != found[2] and all(side.startswith("100") for side in found):
            rows = misplaced(repo, *found)
        if rows:
            reasons.setdefault(name, []).append("our change: " + "\n      ".join([MOVED, *rows]))
            sides.setdefault(name, {1: found[0], 2: found[2], 3: found[1]})
            conflicting.add(name)
    move = dict(release=release, base=base, target=target, start=start, commits=commits,
                conflicts={path: reasons.get(path, []) for path in conflicting},
                # Such a conflict shows no marks, so the versions of both sides belong to it. Our own words do not.
                whole={path: [*(why for why in reasons.get(path, ()) if MOVED not in why),
                              *map(sides[path].get, sorted(sides[path]))]
                       for path in conflicting if path in reasons or not has_markers(content(repo, start, path))},
                renamed=renamed, sides=set(sides), ours=ours)
    folder = source / SAVED if target != base else repo / "nothing"
    move["saved"] = read_saved(repo, folder, base, target)
    seen = folder / LIMITS
    move["seen"] = json.loads(seen.read_text("utf-8")) if seen.exists() else {}
    use_saved(repo, move)
    return move


def correct(repo, move, change, drop):
    """Do what a person changed to the files of this run. Return the tree and everything that is still open."""
    base, target, before = move["base"], move["target"], move["tree"]
    if unknown := set(drop) - paths(repo, base, move["release"]):
        raise RuntimeError("--drop is only for files that the fork changes: " + ", ".join(sorted(unknown)))
    asked = {path: reasons for path, reasons in move["asked"].items() if change["asked"].get(path) != reasons
             or entry(repo, change["tree"], path) != entry(repo, before, path)}
    changes = {}
    for path in sorted(paths(repo, change["tree"], change["result"]) - {COUNTS}):
        now, old, decided = (entry(repo, tree, path) for tree in (before, change["tree"], change["result"]))
        changes[path], problem = join(repo, now, old, decided)
        if problem:
            rows = shown(repo, old, decided) if problem != CLASH else []
            asked[path] = asked.get(path, []) + ["\n      ".join(["your change: " + problem, *rows])]
    for path in drop:
        # What the person wrote into the file with the new name counts.
        for name in {path} | {move["renamed"].get(path, path)} - set(changes):
            changes[name] = entry(repo, target, name)
            asked.pop(name, None)
    tree = edit(repo, before, changes)
    for path in {*changes, *move["asked"]}:
        if has_markers(content(repo, tree, path)):
            asked.setdefault(path, ["there are still conflict markers in it"])
    if not any(path.startswith(RESOURCES) for path in asked) and COUNTS in (
            paths(repo, base, move["release"]) & paths(repo, base, target)):
        # Both sides change these generated percentages whenever they add text.
        tree = edit(repo, tree, {COUNTS: "100644 " + store(repo, translation_counts(repo, tree).encode())})
    for path, text in {**bad_lines(repo, target, tree), **wrong_numbers(repo, target, tree)}.items():
        if target == base:
            raise RuntimeError(f"Correct this in a commit on the release branch:\n  {path}: {text}")
        if not has_markers(content(repo, tree, path)):
            asked[path] = asked.get(path, []) + [text]
    lost, move["limits"] = [], {}
    if target != base:
        # A result says nothing about what was given up since. In the kept folder, the person has seen it.
        lost = sorted((gone(repo, move, tree) | set(() if change["folder"] else move["again"]))
                      - set(drop) - move["given_up"] - set(asked))
        move["limits"] = changed_limits(repo, move["seen"], base, target, tree)
    return tree, asked, lost, [row for row, _ in move["limits"].values() if row not in change["limits"]]


def intent(repo, move, path):
    """Name the commits of both sides that changed a file."""
    names = {path, *(old for old, new in move["renamed"].items() if new == path)}
    for title, side in (("AFFiNE", "target"), ("fork", "release")):
        rows = git(repo, "log", "--format=%h %s", f"{move['base']}..{move[side]}", "--", *names).splitlines()
        yield from (f"    {title:6}  {row}" for row in rows[:6] + [f"and {len(rows) - 6} more"] * (len(rows) > 6))


def describe(repo, move, tree, asked, lost, limits):
    """List everything that a person has to look at."""
    text = []
    for path, reasons in sorted(asked.items()):
        count = len(conflict(7).findall(content(repo, tree, path) or b""))
        text += [f"  {path}" + (f" ({count} conflict{'s' * (count > 1)})" if count else ""),
                 *("    " + reason for reason in reasons), *intent(repo, move, path)]
    if text:
        text.insert(0, "These files need a decision, because AFFiNE and the fork both changed them:")
    if lost:
        text += ["Our change to these files is gone. If that is right, add for each of them --drop <file>:",
                 *("  " + path + move["again"].get(path, "") for path in lost)]
    if limits:
        text += ["AFFiNE changed these limits and rules that our Rust code relies on. Is our code still right?",
                 *("  " + row for row in limits)]
    return "\n".join(text)


def remember(repo, source, move, tree, drop, note):
    """Save what the final tree has beside the merge in the folder WORK, and use it once."""
    work = repo / WORK
    if (source / SAVED).exists():
        shutil.copytree(source / SAVED, work)
    given_up = gone(repo, move, tree)
    for path in (paths(repo, move["tree"], tree) | set(move["asked"]) | set(drop)) - {COUNTS}:
        rows, file = move["saved"].get(path, ()), work / move["target"][:10] / (path + ".patch")
        old, decided = entry(repo, move["start"], path), entry(repo, tree, path)
        # Those of other AFFiNEs stay. This one contains what was decided for older ones, and replaces its own.
        own = [row for row in rows if row["affine"] == move["target"]]
        facts = dict(
            note=note, affine=move["target"], time=int(git(repo, "log", "-1", "--format=%ct", move["target"])),
            whole=move["whole"].get(path), theirs=entry(repo, move["target"], path), dropped=path in given_up,
            seen=sorted(row["digest"] for row in rows if not row["later"] and row not in own),
            was=sorted({digest for row in own for digest in [row["digest"], *row["was"]]}), decided=decided,
            start=None if old == "none" else [old.split()[0], base64.b85encode(zlib.compress(
                git(repo, "cat-file", "blob", old.split()[1], raw=True), 9)).decode()])
        diff = git(repo, "diff", "--binary", "--full-index", "--no-color", "--no-ext-diff", "--no-renames",
                   "--src-prefix=a/", "--dst-prefix=b/", *(edit(repo, EMPTY, {path: side}) for side in (old, decided)),
                   raw=True)
        file.parent.mkdir(parents=True, exist_ok=True)
        head = json.dumps(facts, indent=2, ensure_ascii=False) + "\n"
        file.write_bytes(head.encode("utf-8", "surrogateescape") + diff)
    if move["limits"]:
        work.mkdir(exist_ok=True)
        texts = {**move["seen"], **{name: text for name, (_, text) in move["limits"].items()}}
        (work / LIMITS).write_text(json.dumps(texts, indent=2, sort_keys=True) + "\n", "utf-8")
    move["saved"] = read_saved(repo, work, move["base"], move["target"])
    again = dict(move)
    use_saved(repo, again)
    if again["asked"] or paths(repo, again["tree"], tree) - {COUNTS}:
        raise RuntimeError("The saved decisions lead to other files, so nothing was saved: " + ", ".join(
            sorted({*again["asked"], *paths(repo, again["tree"], tree)} - {COUNTS})))
    move.update(settled=again["settled"], notes=again["notes"])


def finish(repo, move, tree):
    """Write the tree as commits. Return the report."""
    base, target = move["base"], move["target"]
    if target != base:
        # The result contains every decision. Only those for a later AFFiNE are still of use.
        later = {f"{SAVED}{row['name']}/{path}.patch": "100644 " + store(repo, row["file"].read_bytes())
                 for path, rows in move["saved"].items() for row in rows if row["later"]}
        tree = edit(repo, tree, later)
    elif tree != git(repo, "rev-parse", move["release"] + "^{tree}"):
        raise RuntimeError("Replay changed the release tree on its original base")
    stages = write_layers(repo, base, move["commits"], target, tree)
    both = sorted(name for name, path in move["ours"].items() if name not in {*move["settled"], *move["sides"]}
                  and entry(repo, target, name) not in ("none", entry(repo, base, path)))
    for title, names in (("Settled by a saved decision:", sorted(move["settled"])),
                         ("Changed on both sides and merged by git. Read our changes there too:", both)):
        if names:
            print(title)
        for name in names:
            print("  " + ": ".join([name, *move["notes"].get(name, ())]))
            theirs = entry(repo, target, name)
            if theirs != "none" and (where := places(repo, theirs, entry(repo, tree, name))):
                print("    in: " + where)
    return dict(release=move["release"], base=base, target=target, tree=tree, commits=len(move["commits"]),
                stages=stages, saved=move["settled"], review=both)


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


def rehearse(source, target, branch=None, allow_divergent=False, look=False, change=None, note=None, drop=()):
    """Move onto target, or onto the release's own upstream base if it is None.

    A change is what a person did to an earlier result: the tree it was made of,
    the changed tree, the questions that it answers and the folder it stands in.
    """
    release = git(source, "rev-parse", "HEAD")
    saved = source / SAVED
    fresh, stale = saved.with_name("upgrades.new"), saved.with_name("upgrades.old")
    if fresh.exists() and not saved.exists():
        # An earlier run was stopped between the two names. The copy was complete.
        fresh.rename(saved)
    if is_dirty(source):
        raise RuntimeError("Commit or stash tracked changes before rehearsing. Then run the same command again")
    ref = new_branch(source, branch) if branch else None
    repo, folder, keep = Path(tempfile.mkdtemp(prefix="affine-upgrade-")), change and change["folder"], False
    try:
        git(source, "clone", "--shared", "--no-checkout", str(source), str(repo))
        if folder:
            shutil.copytree(folder / ".git/objects", repo / ".git/objects", dirs_exist_ok=True)
        base = fork_base(repo, release)
        pinned = base if target is None else resolve(repo, target)
        if not allow_divergent and not is_ancestor(repo, base, pinned):
            raise RuntimeError("Target is not a descendant of the current upstream base")
        if change and pinned == base:
            raise RuntimeError("Nothing moves here. Commit the corrections to the fork itself")
        move = settle(repo, source, release, pinned)
        change = change or dict(tree=move["tree"], result=move["tree"], asked={}, limits=[], folder=None)
        tree, asked, lost, limits = correct(repo, move, change, drop)
        text = describe(repo, move, tree, asked, lost, limits)
        open_ = sorted([*asked, *lost])
        if look:
            print(text or "Nothing needs a decision.")
            return dict(release=release, base=base, target=pinned, open=open_, saved=move["settled"],
                        constants=len(limits))
        if text:
            # If something is new since then, there is a new folder with all that was done in the old one.
            if keep := not folder or change["tree"] != move["tree"]:
                git(repo, "update-ref", "--no-deref", "HEAD", pinned)
                git(repo, "read-tree", "-u", "--reset", tree)
            state = (repo if keep else folder) / ".git" / STATE
            state.with_suffix(".new").write_text(json.dumps(dict(
                target=pinned, branch=branch, allow_divergent=allow_divergent, tree=move["tree"], asked=move["asked"],
                limits=[row for row, _ in move["limits"].values()])))
            state.with_suffix(".new").rename(state)
            if keep and folder:
                shutil.rmtree(folder, ignore_errors=True)
            folder = state.parents[1]
            raise NeedsPerson(f"{text}\n\n{HOW_TO_DECIDE.format(folder, command('--continue', folder))}", open_)
        if change["asked"] or change["limits"] or drop or change["tree"] != change["result"]:
            remember(repo, source, move, tree, drop, note)
        report = finish(repo, move, tree)
        if git(source, "rev-parse", "HEAD") != release or is_dirty(source):
            raise RuntimeError("Source changed during rehearsal. Run the same command again")
        if (repo / WORK).exists():
            # A full disk must not leave half of the decisions.
            saved.mkdir(parents=True, exist_ok=True)
            for left in (fresh, stale):
                shutil.rmtree(left, ignore_errors=True)
            shutil.copytree(repo / WORK, fresh)
            saved.rename(stale)
            fresh.rename(saved)
            shutil.rmtree(stale, ignore_errors=True)
            print("Saved in", saved)
        if branch:
            candidate = git(repo, "rev-parse", "HEAD")
            git(source, "fetch", "--no-tags", "--no-write-fetch-head", str(repo), "HEAD")
            git(source, "update-ref", ref, candidate, "0" * 40)
            report.update(branch=branch, candidate=candidate)
        if folder:
            shutil.rmtree(folder, ignore_errors=True)
        return report
    except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
        if isinstance(error, NeedsPerson) or not folder:
            raise
        keep = False
        raise RuntimeError(f"{error}\nYour work is still in {folder}") from error
    finally:
        if not keep:
            shutil.rmtree(repo, ignore_errors=True)


def go_on(source, folder, drop, note, branch=None):
    """Take what a person decided in the kept folder."""
    if not (folder / ".git" / STATE).is_file():
        raise RuntimeError(f"{folder} was not left by this command. Start again with {command('<target>')}")
    state = json.loads((folder / ".git" / STATE).read_text())
    if unknown := git(folder, "ls-files", "--others", "--exclude-standard"):
        raise RuntimeError("Git does not know these files. Add those that belong to the result with\n"
                           f"  git -C {folder} add <file>\nand delete the others:\n{unknown}\n"
                           f"Then run the same command again")
    git(folder, "add", "-u")
    change = dict(state, result=git(folder, "write-tree"), folder=folder)
    return rehearse(source, state["target"], branch or state["branch"], state["allow_divergent"],
                    change=change, note=note, drop=drop)


def take(source, result, target, **options):
    """Take the corrections that a branch of this command has beside what the command wrote."""
    base = fork_base(source, result)
    series = git(source, "rev-list", "--reverse", f"{base}..{result}").split()
    tree = re.search(r"^as tree ([0-9a-f]{40})\.$", git(source, "log", "-1", "--format=%b", series[2])
                     if len(series) > 2 else "", re.M)
    if not tree or git(source, "rev-parse", series[2] + "^{tree}") != tree[1]:
        raise RuntimeError(f"The first three commits of {result} are not as this command wrote them, so the "
                           "corrections cannot be told from the rest. Make a new branch and repeat them there:\n"
                           f"  {command(base, '--branch', 'ext-upgrade-<name>')}\n  git cherry-pick <the corrections>")
    change = dict(tree=tree[1], result=git(source, "rev-parse", result + "^{tree}"), asked={}, limits=[], folder=None)
    return rehearse(source, target or base, change=change, **options)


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
        options = dict(branch=args.branch, allow_divergent=args.allow_divergent)
        if args.folder:
            done = go_on(ROOT, args.folder.resolve(), args.drop, args.note, args.branch)
        elif args.result:
            done = take(ROOT, args.result, args.target, note=args.note, drop=args.drop, **options)
        else:
            done = rehearse(ROOT, None if args.current_base else args.target or "canary", look=args.look, **options)
        print(json.dumps(done))
    except NeedsPerson as stop:
        annotate(f"A person has to decide on {len(stop.files)} file(s):\n" + "\n".join(stop.files)
                 if stop.files else "AFFiNE changed limits that our Rust code relies on")
        print(stop)
        parser.exit(1, "Upgrade stopped: a person has to decide\n")
    except (RuntimeError, OSError, subprocess.TimeoutExpired) as error:
        annotate(str(error))
        parser.exit(1, f"Upgrade stopped: {error}\n")
