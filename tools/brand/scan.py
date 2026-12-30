#!/usr/bin/env python3
"""Search finished builds for the name, the addresses and the logo of AFFiNE.

    python3 scan.py --tree TREE OUTPUT...

TREE is the branded tree the outputs were built from (it knows the pictures
that must be gone). An OUTPUT is a folder or a file; archives are opened, also
inside each other: zip, apk, jar, tar, tar.gz, deb, asar, AppImage. allowed.txt
lists what may stay and why. Anything else is printed, and the exit code is 1.
"""

import argparse
import hashlib
import io
import json
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
FIND = re.compile(
    # As a word: aboutAFFiNE and AFFiNEWorkspace are names in the code.
    rb"(?<![A-Za-z0-9_$])(?:Better)?AFFiNE(?![A-Za-z0-9_$])|(?<=\\[nt])AFFiNE(?![A-Za-z0-9_$])|BetterAffine"
    rb"|toeverything|affine\.(?:pro|fail|run|vip)\b(?!-)|affineassets|getaffineapp"
    rb"|AffineOfficial|affine-web-clipper"
    # The old logo, drawn: from the icon package (two versions), the admin
    # pages, the AI avatar and Android.
    rb"|m21\.602 18\.535-1\.456|M3\.462 20\.18c-\.427|M18\.6172 16\.2657|M30\.6764"
)
ARCHIVE = re.compile(r"\.(zip|apk|aab|jar|snapshot|affine)$")
AROUND = 90  # bytes shown on both sides of a find
WIDE = 3000


def allowed_rules():
    rules = []
    for number, line in enumerate((HERE / "allowed.txt").read_text().splitlines(), 1):
        if not line.strip() or line.startswith("#"):
            continue
        parts = re.split(r"\t+", line)
        if len(parts) != 3:
            sys.exit(f"allowed.txt:{number}: needs file pattern, text pattern and reason, with tabs between")
        rules.append((re.compile(parts[0]), re.compile(parts[1].encode()), parts[2]))
    return rules


class Scan:
    def __init__(self, pictures):
        self.rules = allowed_rules()
        self.pictures = pictures
        self.used = Counter()
        self.found = defaultdict(list)
        self.files = 0
        self.seen = {}

    def data(self, name, data):
        self.files += 1
        digest = hashlib.sha256(data).hexdigest()
        if digest in self.pictures:
            self.found[name].append(f"the old picture {self.pictures[digest]}")
        if ARCHIVE.search(name) and data[:2] == b"PK":
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                for member in archive.namelist():
                    self.text(f"{name}!{member}", member.encode())
                    self.data(f"{name}!{member}", archive.read(member))
        elif re.search(r"\.(tar(\.(gz|xz|zst))?|tgz)$", name):
            with tarfile.open(fileobj=io.BytesIO(data)) as archive:
                for member in archive:
                    if member.isfile():
                        self.data(f"{name}!{member.name}", archive.extractfile(member).read())
        elif name.endswith(".asar"):
            size = int.from_bytes(data[4:8], "little")
            length = int.from_bytes(data[12:16], "little")
            self.asar(name, json.loads(data[16 : 16 + length]), data, 8 + size)
        elif name.endswith(".deb"):
            at = 8
            while at < len(data):
                member, size = data[at : at + 16].decode().strip().rstrip("/"), int(data[at + 48 : at + 58])
                body = data[at + 60 : at + 60 + size]
                if member.endswith(".zst"):
                    body = subprocess.run(["zstd", "-dc"], input=body, stdout=subprocess.PIPE, check=True).stdout
                    member = member[:-4]
                self.data(f"{name}!{member}", body)
                at += 60 + size + size % 2
        elif name.endswith(".AppImage"):
            with tempfile.TemporaryDirectory() as folder:
                file = Path(folder) / "app"
                file.write_bytes(data)
                file.chmod(0o755)
                subprocess.run([file, "--appimage-extract"], cwd=folder, check=True, stdout=subprocess.DEVNULL)
                self.folder(Path(folder) / "squashfs-root", name + "!")
        else:
            self.text(name, data)

    def asar(self, name, node, data, base):
        for key, entry in node.get("files", {}).items():
            path = f"{name}{'/' if '!' in name else '!'}{key}"
            if "files" in entry:
                self.asar(path, entry, data, base)
            elif "offset" in entry:
                start = base + int(entry["offset"])
                self.data(path, data[start : start + entry["size"]])

    def text(self, name, data):
        for match in FIND.finditer(data):
            start = max(0, match.start() - WIDE)
            around = data[start : match.end() + WIDE]
            offset = match.start() - start
            for number, (file, text, _) in enumerate(self.rules):
                if file.search(name) and any(
                    m.start() <= offset and m.end() >= offset + len(match[0]) for m in text.finditer(around)
                ):
                    self.used[number] += 1
                    break
            else:
                short = data[max(0, match.start() - AROUND) : match.end() + AROUND]
                self.found[name].append(re.sub(rb"[^\x20-\x7e\x80-\xff]+", b" ", short).decode(errors="replace"))

    def folder(self, root, prefix):
        for file in sorted(root.rglob("*")):
            name = prefix + file.relative_to(root).as_posix()
            if file.is_file() and not file.is_symlink() and not name.endswith(".map"):
                self.text(name, file.name.encode())
                self.data(name, file.read_bytes())


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--tree", required=True)
    parser.add_argument("--all", action="store_true", help="print every find, not the first three of a file")
    parser.add_argument("outputs", nargs="+")
    options = parser.parse_args()
    marker = Path(options.tree) / ".brand.json"
    if not marker.is_file():
        sys.exit(f"{options.tree} is not branded")
    pictures = json.loads(marker.read_text()).get("pictures")
    if pictures is None:
        sys.exit(f"{options.tree} is half branded")
    scan = Scan(pictures)
    for output in map(Path, options.outputs):
        if output.is_dir():
            scan.folder(output, output.as_posix().rstrip("/") + "/")
        else:
            scan.data(output.as_posix(), output.read_bytes())
    for name, finds in scan.found.items():
        print(f"{name}: {len(finds)}")
        for find in finds if options.all else finds[:3]:
            print(f"    {find}")
    for number, (_, _, reason) in enumerate(scan.rules):
        if scan.used[number]:
            print(f"allowed {scan.used[number]:6}  {reason}")
    total = sum(map(len, scan.found.values()))
    print(f"{scan.files} files, {total} places left in {len(scan.found)} files")
    sys.exit(bool(total))


if __name__ == "__main__":
    main()
