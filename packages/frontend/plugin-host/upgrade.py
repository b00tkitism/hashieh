"""Rehearse the fork's commits in isolation. Never switch, push or deploy."""

import argparse
import json
import math
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory


ROOT = Path(__file__).resolve().parents[3]
UPSTREAM = "https://github.com/toeverything/AFFiNE.git"
HOST = "packages/frontend/plugin-host/"
WORKSPACE = {"yarn.lock", "tools/utils/src/workspace.gen.ts"}
PROJECT = "packages/frontend/apps/ios/App/App.xcodeproj/project.pbxproj"
RESOURCES = "packages/frontend/i18n/src/resources/"
COUNTS = "packages/frontend/i18n/src/i18n-completenesses.json"
GENERATED = "packages/frontend/i18n/src/i18n.gen.ts"
PATCHES = ".yarn/patches/"
STAGES = {"host": None, "seams": "seams", "distribution": "shift"}
SHA = re.compile("[0-9a-f]{40}")


def git(repo, *args, check=True):
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0")
    for role in ("AUTHOR", "COMMITTER"):
        env[f"GIT_{role}_NAME"] = "b00tkitism"
        env[f"GIT_{role}_EMAIL"] = "alom4hdi@gmail.com"
    result = subprocess.run(
        ["git", "-c", "core.hooksPath=/dev/null", "-c", "rerere.enabled=false",
         "-c", "commit.gpgSign=false", *args],
        cwd=repo, text=True, env=env, capture_output=True, timeout=300,
    )
    if result.returncode:
        if check:
            raise RuntimeError(result.stderr.strip() or result.stdout.strip() or
                               f"{args[0]} failed: {result.returncode}")
        return None
    return result.stdout.rstrip("\n")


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


def reconcile_versions(repo):
    # Accept only disjoint numeric version and branding edits. Compare the
    # original bytes, including line endings, and refuse mode changes.
    path = repo / PROJECT
    if path.is_symlink() or not path.is_file():
        return False
    modes = git(repo, "ls-files", "-u", "--", PROJECT).splitlines()
    if len(modes) != 3 or any(not row.startswith("100644 ") for row in modes):
        return False
    version = re.compile(rb"\s*(MARKETING_VERSION|CURRENT_PROJECT_VERSION) = \d+(?:\.\d+)*;")
    brand = re.compile(rb"\s*(DEVELOPMENT_TEAM|PRODUCT_BUNDLE_IDENTIFIER) = [^;]+;")
    lines = [
        subprocess.check_output(["git", "show", f":{stage}:{PROJECT}"], cwd=repo)
        .splitlines(keepends=True)
        for stage in (1, 2, 3)
    ]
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
    path.write_bytes(b"".join(merged))
    git(repo, "add", "--", PROJECT)
    git(repo, "commit", "-C", "CHERRY_PICK_HEAD")
    return True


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


def recalculate_counts(repo):
    # Both sides change these generated percentages whenever they add text.
    # Every translation file has already merged cleanly at this point.
    (repo / COUNTS).write_text(translation_counts(repo), "utf-8")
    git(repo, "add", "--", COUNTS)
    git(repo, "commit", "--allow-empty", "-C", "CHERRY_PICK_HEAD")


def fork_series(repo, release):
    """Return the upstream base and every (commit, parent) above it, oldest first.

    Published history only grows, so the base cannot be a fixed distance from
    the release. It is the parent of the one commit that added the host.
    """
    added = git(repo, "log", "--full-history", "--diff-filter=A", "--format=%H", release,
                "--", HOST + "package.json").split()
    if len(added) != 1:
        raise RuntimeError(f"Expected exactly one commit to add the host, found {len(added)}")
    base = git(repo, "rev-parse", "--verify", added[0] + "^")
    series = git(repo, "rev-list", "--reverse", "--topo-order", "--parents", base + ".." + release)
    commits = [line.split() for line in series.splitlines()]
    parent = base
    for row in commits:
        if row[1:] != [parent]:
            raise RuntimeError("Expected linear history above the upstream base")
        parent = row[0]
    if len(commits) < len(STAGES):
        raise RuntimeError("Expected commits in this order: host, seams, distribution")
    return base, commits


def replay(repo, release, target):
    base, commits = fork_series(repo, release)
    upstream = paths(repo, base, target)
    print("Release", release, "base", base, "target", target, flush=True)
    git(repo, "switch", "--detach", target)
    stages = []
    # Commits after the first three are published fixes. They may span layers.
    names = [*STAGES, *["follow-up"] * (len(commits) - len(STAGES))]
    for stage, (commit, parent) in zip(names, commits, strict=True):
        files = paths(repo, parent, commit)
        host_files = {name for name in files if name.startswith(HOST)}
        if stage == "host":
            valid = HOST + "package.json" in files and files - host_files <= WORKSPACE
        elif stage in STAGES:
            valid = host_files == {HOST + "test/" + STAGES[stage] + ".test.mjs"}
        else:
            valid = bool(files)
        if not valid:
            raise RuntimeError(f"Unexpected {stage} boundary in {commit}")
        overlap = sorted(files & upstream)
        print(stage, commit, "review:", ", ".join(overlap) or "no overlapping files")
        reconciled = recalculated = False
        try:
            git(repo, "cherry-pick", commit)
        except RuntimeError as error:
            conflicts = git(repo, "diff", "--name-only", "--diff-filter=U")
            if conflicts == COUNTS:
                recalculate_counts(repo)
                recalculated = True
            elif stage == "distribution" and conflicts == PROJECT and reconcile_versions(repo):
                reconciled = True
            else:
                raise RuntimeError(f"Stopped at {stage} {commit}: {conflicts or error}") from None
        # Recalculated counts can equal upstream's, which leaves that file unchanged.
        ignored = {COUNTS} if recalculated else set()
        if paths(repo, "HEAD^", "HEAD") - ignored != files - ignored:
            raise RuntimeError(f"Review changed path set in {stage}")
        stages.append(dict(stage=stage, source=commit, review=overlap,
                           reconciled_versions=reconciled, recalculated_counts=recalculated,
                           tree=git(repo, "rev-parse", "HEAD^{tree}")))
    # The generator ends lines with spaces when a text has several lines, and an
    # empty context line of a patch is one space.
    git(repo, "diff", "--check", target, "HEAD", "--", ".",
        ":(exclude)" + GENERATED, ":(exclude)" + PATCHES)
    replayed = git(repo, "rev-list", "--count", target + "..HEAD")
    if (git(repo, "rev-parse", f"HEAD~{len(commits)}") != target or
            int(replayed) != len(commits) or git(repo, "status", "--porcelain")):
        raise RuntimeError("Unexpected base or uncommitted changes")
    tree = stages[-1]["tree"]
    if target == base and tree != git(repo, "rev-parse", release + "^{tree}"):
        raise RuntimeError("Replay changed the release tree on its original base")
    return dict(release=release, base=base, target=target, tree=tree, stages=stages)


def rehearse(source, target, branch=None, allow_divergent=False):
    """Replay onto target, or onto the release's own upstream base if it is None."""
    release = git(source, "rev-parse", "HEAD")
    if git(source, "status", "--porcelain", "--untracked-files=no"):
        raise RuntimeError("Commit or stash tracked changes before rehearsing")
    if branch:
        if not re.fullmatch(r"ext-upgrade-[a-zA-Z0-9._-]+", branch):
            raise RuntimeError("Use a new branch named ext-upgrade-<name>")
        ref = "refs/heads/" + branch
        git(source, "check-ref-format", ref)
        if git(source, "show-ref", "--verify", "--quiet", ref, check=False) is not None:
            raise RuntimeError("Branch already exists; choose a fresh name")
    with TemporaryDirectory(prefix="affine-upgrade-") as directory:
        repo = Path(directory)
        git(source, "clone", "--shared", "--no-checkout", str(source), str(repo))
        base, _ = fork_series(repo, release)
        pinned = base if target is None else resolve(repo, target)
        if not allow_divergent and git(repo, "merge-base", "--is-ancestor", base,
                                      pinned, check=False) is None:
            raise RuntimeError("Target is not a descendant of the current upstream base")
        result = replay(repo, release, pinned)
        if branch:
            candidate = git(repo, "rev-parse", "HEAD")
            git(source, "fetch", "--no-tags", "--no-write-fetch-head", str(repo), "HEAD")
            if (git(source, "rev-parse", "HEAD") != release or
                    git(source, "status", "--porcelain", "--untracked-files=no")):
                raise RuntimeError("Source changed during rehearsal")
            git(source, "update-ref", ref, candidate, "0" * 40)
            result.update(branch=branch, candidate=candidate)
        return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    choice = parser.add_mutually_exclusive_group()
    choice.add_argument("target", nargs="?", default="canary",
                        help="Upstream branch, refs/tags/<name>, or full commit ID")
    choice.add_argument("--current-base", action="store_true",
                        help="Replay on the upstream commit this release already uses")
    parser.add_argument("--branch", help="Save a new local ext-upgrade-* branch for full CI")
    parser.add_argument("--allow-divergent", action="store_true",
                        help="Permit a historical or unrelated upstream rehearsal")
    args = parser.parse_args()
    try:
        print(json.dumps(rehearse(ROOT, None if args.current_base else args.target,
                                  args.branch, args.allow_divergent)))
    except (RuntimeError, subprocess.TimeoutExpired) as error:
        parser.exit(1, f"Upgrade stopped: {error}\n")
