# The brand

AFFiNE's sources stay as they are in this repository. One command turns a copy of
them into Hashieh (حاشیه) right before a build:

```sh
mkdir copy && git archive HEAD | tar x -C copy
python3 -B copy/tools/brand/brand.py apply copy     # then install and build in copy
python3 -B copy/tools/brand/scan.py --tree copy OUTPUT...   # after the build
```

`apply` needs Python 3.10 and nothing else. It works everything out first; if
one thing does not fit, it lists all problems and changes nothing. If writing
itself breaks off (disk full), it says so, and neither command accepts that copy
any more. It refuses a git checkout and a tree that is branded already. To build AFFiNE's own look,
leave the command out.

| File              | Contents                                                                                                                                                                                                                                     |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `table.py`        | everything that is replaced, removed or kept, and why                                                                                                                                                                                        |
| `reviewed.txt`    | what a person has read once: each line in which the name is replaced, each region that is cut (as a digest), the English texts, the pictures, and lines that keep the name in files the table does not edit (`stays`: Rust, CSS, AI prompts) |
| `allowed.txt`     | where the finished build may still say AFFiNE, and why                                                                                                                                                                                       |
| `visible.mjs`     | walks through a running server in light, dark, Persian and phone width, reads every visible text and takes pictures; use an empty test server                                                                                                |
| `assets/`         | our pictures; `draw.py TREE` draws them again (needs Pillow)                                                                                                                                                                                 |
| `known-tests.txt` | the nine tests of AFFiNE that fail on a branded copy, and why                                                                                                                                                                                |
| `test_brand.py`   | runs in CI                                                                                                                                                                                                                                   |

## After an upgrade of AFFiNE

1. Run `apply` on a copy of the moved tree. No output but the last line: done.
2. `not found`, `found 0 times`, `is gone`: AFFiNE changed a place that `table.py`
   edits. Read it and correct the entry, or delete it if the place is gone.
3. `an address of AFFiNE that table.py does not know`: decide whether the link
   goes (an entry in `EDITS`) or stays (`KEPT_ADDRESSES`, with the reason).
4. `not reviewed yet` / `reviewed, but not there any more`: read each line. Is it a
   text for people? Fine. Is it a value that is stored or sent? Add it to
   `PROTECTED`. For a cut, look at what AFFiNE has inside it now. For a picture,
   look at it. Then `python3 -B tools/brand/brand.py accept COPY`, with an
   unbranded copy, writes the new `reviewed.txt`. Commit it.
5. `stays`: a line with the name in Rust, CSS or the AI prompts that nothing
   changes. If people can read it, it needs an entry in `EDITS`.
6. Run the tests on the branded copy too. Only those in `known-tests.txt` fail.

The scan finds the name as it is written in a build. It does not find it when it
is spelled with escapes (`\u0046`), split over tags, or inside `.gz` and pictures.

## What stays AFFiNE's on purpose

- Names nobody sees: packages, `affine:*` blocks, storage keys, databases, cookies,
  the `affine://` address, the Android id `ir.abnoos.betteraffine`, prompt names.
- The data folder of the desktop app and its entry in the keyring, `BetterAFFiNE`.
  With another name the app would start empty and signed out. So the branded and
  the unbranded app share one profile, and going back is installing the other one.
- Licences and copyright. `/licenses.txt` holds them; Settings > About links to it.
- Everything about AFFiNE's plans and licences: code, texts, support address.
- AFFiNE Cloud in the apps, for people who are signed in to it. Others do not see
  it (nor its plans, nor as a place for a new workspace), and the app does not
  contact it. Its address still works under "connect to a server". One rule, in
  `assets/unused-cloud.ts.in`: the app is silent until a person begins to sign in
  there, by whatever way, and again after signing out. Only AFFiNE's sync of the
  person's settings still tries to connect until the app is closed.

## Differences a person can notice

- PDF export and Typst: Chinese, Japanese and Korean letters are missing in the
  apps. AFFiNE loads a font for them (SarasaGothicCL, 13 MB) from its own server,
  which gives it to its own website and apps, not to a page of our server. We have
  no font with these letters.
- The HTML preview of a code block runs without storage: `localStorage` throws a
  SecurityError there. It would otherwise see the notes and the session of the app.
