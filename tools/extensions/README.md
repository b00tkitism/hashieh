# BetterAFFiNE builds

The fork starts with three commits covering the host and workspace registration, integration seams, and distribution. Publish later fixes as new commits. An AFFiNE upgrade starts a fresh branch with the same three layers. This branch targets AFFiNE `216fe12f27018d6eb1b35776bf8a5cb0d03cadb6` (0.27.5). SDK 1.1.0, the test kit and the catalog packages build independently in the `extensions` checkout. The [extension workflow](../../.github/workflows/extensions.yml) pins the matching SDK revision.

## Build the clients for a deployment

Select the reviewed SDK checkout before compiling any renderer. The same catalog feeds web, mobile web, Android, iOS and Electron. Every user gets the packages the operator includes for their platform. There is no Plugins settings page, catalog address, installation prompt, update badge or per-user enable list. Feature-specific sections registered by a package can still appear in the app.

Run these commands from the fork root with the pinned SDK in the sibling `extensions` directory. Install the fork dependencies with `yarn install --immutable` first.

```sh
npm --prefix ../extensions ci
npm --prefix ../extensions run market:build
unset AFFINE_DEVELOPMENT_PLUGINS
export AFFINE_DEPLOYMENT_PLUGINS="$(cd ../extensions/marketplace/catalog && pwd)"
export BUILD_TYPE=stable PUBLIC_PATH=/
for target in web mobile android ios electron-renderer; do
  yarn affine "@affine/$target" build
done
node tools/extensions/verify-deployment.mjs "$AFFINE_DEPLOYMENT_PLUGINS" \
  packages/frontend/apps/{web,mobile,android,ios,electron-renderer}/dist
```

Keep this environment for packaging and any step that rebuilds a renderer. Copy the native assets with Capacitor. Run the same verifier on the copied public directories and on the extracted renderer from each finished package. It compares all package bytes with the selected catalog, checks for extra or stale copies and rejects a pack in an entry script or worker. Use `--absent` to check a build that must omit the catalog. It accepts the empty loader in a client built without a catalog and rejects any remaining package entries or files.

The build validates the local catalog and embeds its files in a lazy application chunk. Installed clients read only that chunk. Each package and asset is verified before use. Users never need a marketplace connection. A new selection requires rebuilding and rolling out the clients. The desktop main process, admin console and disabled builds receive no deployment bytes. The combined limit is 128 MiB of distinct file content across all packages and retained versions, with 512 MiB of total reads including repeated files and listed ZIPs. An explicitly empty catalog fails validation. To withdraw the last package, unset `AFFINE_DEPLOYMENT_PLUGINS` and rebuild the clients with development mode off. Setting `AFFINE_ENABLE_PLUGINS=false` disables execution.

Use **Review access** in the command palette or mobile tools sheet for personal permissions, current system shortcuts and workspace rules. Explicit refusals survive updates. Old catalog approvals and folder handles do not grant rights to the shipped packages. Existing cloud record enrollments need administrator review for the new package digest. Account, workspace and action confirmation checks remain in force.

For local authoring and the catalog test suites only, unset `AFFINE_DEPLOYMENT_PLUGINS` and set `AFFINE_DEVELOPMENT_PLUGINS=true` before building. This separate build includes the manager and its HTTPS catalog and developer workflows. The build rejects both modes together. A URL or saved preference cannot switch modes. The previous `AFFINE_PLUGIN_CATALOG` flag has no effect.

Declare an exact `sdkVersion`. Use `"sdkVersion": "1.1.0"` for the new permissions, required features and isolated programs. The host also accepts 1.0.0 manifests using the previous permission set. Check `ctx.env.supports(name)` before using optional features. Server-backed operations require matching migrations, server and worker. Each package has its own release version. Keep upstream-specific code in the host adapters for selections, local snapshots, transactions, presence, custom schemas and Edgeless. Schema registration runs synchronously in `configure` before the application import. `activate` runs after first render. Keep the host and CLI shared module tables in sync. Duplicate module instances can break editor behavior even when the code typechecks.

## Development catalog

In a development build, **Settings → Plugins → Add plugin** accepts a trusted HTTPS catalog. Use `https://<server>/web/plugins/` for the marketplace feed or an origin serving its `/plugins/` alias. Install packages under **Available from server**.

## Move to a new AFFiNE

The published branch stays as it is. You get a new branch `ext-upgrade-<name>`, and nothing is pushed or deployed. You need Python 3.10, Git 2.40 and a full clone of the fork, with the release branch checked out and nothing uncommitted.

1. **Look first.** This names everything that needs a decision, and the commits of both sides behind it. It changes nothing.

   ```sh
   python3 -B packages/frontend/plugin-host/upgrade.py --look
   ```

   Without a name, the target is the newest `canary`. For a release add `refs/tags/<name>`, for a certain commit its full ID.

2. **Move.** Use the commit ID that step 1 printed after `to AFFiNE`, so that all later steps mean the same AFFiNE.

   ```sh
   python3 -B packages/frontend/plugin-host/upgrade.py <commit ID> --branch ext-upgrade-review
   ```

   If it ends with a line that starts with `{"release"`, go to step 4. Earlier decisions were used by themselves. Beside each file that they settled, the tool says what AFFiNE did to it.

3. **Decide, if it asks.** The command keeps a folder with the merged files, and prints its path, what to do in it and the command that goes on. That command saves the decisions in `packages/frontend/plugin-host/upgrades/`. Commit that folder on the release branch, so that the nightly check knows the decisions too.

   - A **file with conflict markers** needs one text that does what both sides want.
   - Markers with **`now`, `then` and `decided`** stand around an earlier decision that touches lines which have changed since. `then` is what the person saw, `decided` is what they made of it.
   - An **earlier decision without markers** is shown with its changed lines, and the tool says whether it is in the file already. It asks because the lines landed below other headings than before, because the conflict is not the same as then, or because the decision was made for a later AFFiNE. Check that it is right and in the right place.
   - **Before and after** list the lines that our change adds (`+`) or removes (`-`), and the headings above them. If the merge kept our change as it was, there would be no difference.
   - A **new file** has to be named with `git add` in that folder. Files that git does not know there, such as the backups of an editor, are refused. Files that git ignores are ignored.
   - **Our change is gone** means that AFFiNE now has the same text. If AFFiNE does the same as we did, name the file with `--drop <file>`. It becomes AFFiNE's file. If AFFiNE changes that file later, the tool asks once more.
   - **Changed limits and rules** are values of AFFiNE that our server code uses. Check that ours still fits. Running the command says that it does.

   If something is still open after that command, it says what, and you go on in the folder that it names.

4. **Read** the files listed under `Settled by a saved decision` and `Changed on both sides and merged by git`. Git joined their lines, but it does not know whether they still work together. After `in:` stand the methods that contain our changes now. Look at these first, above all where the tool adds how many have the same name.

5. **Set up a folder for the checks.** Use the Node version from `.nvmrc`. `corepack enable` once gives you the Yarn version of the repository.

   ```sh
   git worktree add ../affine-review ext-upgrade-review
   cd ../affine-review
   corepack enable
   yarn install --immutable
   ```

   The installation also builds the templates and the database client. If you copy `node_modules` instead, run `node build-edgeless.mjs && node build-stickers.mjs` in `packages/frontend/templates` and `prisma generate` in `packages/backend/server` yourself. Without them, the type check reports missing files and wrong types.

6. **Check the apps.** Run everything under [Local checks](#local-checks) here, with `../affine-review` in place of `../affine`.

7. **Check the server.** Run everything under [Server checks](#server-checks) here. The workflow runs selected server tests. Run the separate restore and worker checks in an isolated environment before release.

8. **Correct what fails.** Commit the corrections on `ext-upgrade-review`. Then save them from the release branch, or the next run starts without them:

   ```sh
   python3 -B packages/frontend/plugin-host/upgrade.py --result ext-upgrade-review --branch ext-upgrade-review-2
   ```

   This gives a new branch with the corrections inside its three commits. Repeat the checks that failed. The tool takes the AFFiNE that the branch was made for, or another one if you name its commit ID. The fork can have changed since. Only the first three commits of the branch must be as the tool wrote them, so correct with new commits and do not rewrite these.

9. **Ready to push.** Push the last branch to the personal fork. This starts the **Extension host** workflow. When it passes, this branch is the new release branch, and the next move starts from it. The new branch contains the decisions, so their files are gone from it. Only those for a still newer AFFiNE stay.

10. **Before the server is updated, back up its database and files.** An AFFiNE update can delete tables, and then the old server cannot start without the backup. See [Going back](#going-back).

11. **Refresh database statistics.** Run `ANALYZE;` in the AFFiNE PostgreSQL database after each import or restore and again after the upgrade migrations finish. Do this before reopening the service or measuring performance. PostgreSQL uses these statistics to choose query plans. The Hashieh deployment script runs this step automatically on upgrade and rollback.

### How it works

The tool finds AFFiNE's commit below the fork from the commit that added the host. It merges the whole change of the fork once, so a file conflicts at most once, however many commits changed it. The result is three commits: the host, with `yarn.lock` and the workspace list, the seams in AFFiNE's code, and the distribution. Every file is in exactly one of them. The same input gives the same commit IDs on every machine.

These need no person: version and branding lines in the Xcode project, and the translation percentages, which are counted again.

It stops if the numbers of the two parsers could be mixed up, if a change of ours disappears without being named, if a limit that our Rust code uses changed, or if conflict markers are left. Spaces and line endings are never a reason. For limits it compares constants, and functions that our code names by their path, in AFFiNE's Rust code. It cannot notice a changed rule that our code only copies, such as the accepted form of a file key. The checks of the server have to show that. `limits.json` holds the values that a person has seen last.

**There is one rule for everything a person decided.** `upgrades/<AFFiNE commit>/<path of the file>.patch` holds the whole file that the person started from, packed, and the change to the file that they made of it. The next move lets git join three texts: the file as it is now, the one from then, and the one decided on. If git finds no conflict, the result is used, and the tool says what AFFiNE did to the file. Otherwise it asks and shows the old decision. The same goes for corrections with `--result` and `--continue`.

Git can put a change into a wrong place without a conflict, for example if AFFiNE adds a second method that looks the same. So after every merge the tool compares our change with what it was before: it must add and remove the same lines below the same headings, which are the lines above that are indented less, such as a method and its class. If not, it asks and shows both. It cannot see a difference between two methods of one class with the same name, or if AFFiNE renames one method and gives its old name to another. That is why it lists the places of our changes at the end.

A file that was deleted, moved, replaced by a link or is not text is decided as a whole.

`--note` explains a decision for the next person. A decision is only used as long as its patch leads to the file that was decided on. If you edit or damage one, the tool names it. Delete the file to be asked again.

**Each AFFiNE version has its own decisions.** A new decision never changes or deletes one for another version. If you move to an older AFFiNE again, its own decisions are used, and the tool names those for later versions that it left out. If the older one has none, those for later versions are proposed, and the tool asks.

If a run stops because the disk is full, the kept folder still has your work, and the message says where it is. Repeat the command when there is space.

`--current-base` checks the fork on the AFFiNE that it already uses. The workflow does this for each push, and moves to the newest `canary` every night. If a person has to decide, the job **upstream** fails and names the files in an annotation, which people without an account can read as well. GitHub only runs the schedule of the default branch.

### Going back

The server remembers which files each document uses, together with the number of the parser that found them. It deletes unused files only on the word of its own number. AFFiNE counts 1, 2, 3. Ours is `1,000,000 × plugin number + AFFiNE's number`, for example 3,000,003, so the two never share one.

- **From V11 (number 3) to this version:** all documents are read again before anything is deleted.
- **From this version back to V11, or to AFFiNE itself:** they are read again there too. But those servers do not know the references of plugins, and delete files that only plugins use once they are older than 30 days. Restore the backup of the files together with that of the database.

If the server cannot read a document completely, or if plugins name more than 10,000 files in it, it deletes no file of that workspace. It writes that to its log once, with the name of the document, and tries again when the document changes.

## Local checks

Use the Node version from `.nvmrc` and `corepack enable` for the checked-in Yarn version. Run `npm ci` in `../extensions` first. The following fixture checks use a separate development build. For an operator build, leave the manager disabled and run `node tools/extensions/test-deployment.mjs "$AFFINE_DEPLOYMENT_PLUGINS"` after building both web clients. Repeat with `--mobile`, `--webkit` and both flags.

```sh
yarn install --immutable
yarn typecheck
yarn workspace @affine-ext/host typecheck
yarn workspace @affine-ext/host test
node packages/frontend/plugin-host/test/sdk-contract.mjs ../extensions
npm --prefix ../extensions run test:host -- ../affine
npm --prefix ../extensions run test:kit -- ../affine
npm --prefix ../extensions run upgrade -- ../affine
yarn playwright install --with-deps chromium webkit
unset AFFINE_DEPLOYMENT_PLUGINS
AFFINE_DEVELOPMENT_PLUGINS=true PUBLIC_PATH=/ yarn affine @affine/web build
CI=1 npm --prefix ../extensions run test:native -- ../affine
CI=1 npm --prefix ../extensions run test:native -- ../affine --webkit
node packages/frontend/plugin-host/test/e2e.mjs
node packages/frontend/plugin-host/test/catalog-ui.mjs
node packages/frontend/plugin-host/test/transfer.mjs
node packages/frontend/plugin-host/test/local-suite.mjs
```

`--with-deps` also installs the system libraries of the browsers and asks for your password. Without `CI=1`, the native check only uses packages that npm has in its cache, and fails on a new machine.

The SDK commands assume sibling `affine` and `extensions` checkouts. The SDK upgrade check is read-only by default. Review declaration drift and shared module identity before regenerating anything. The workflow pins the external SDK separately.

The last command serves the production bundle at an ephemeral loopback origin. It passes additional arguments to Playwright, e.g. `all-page.spec.ts` or `--workers=1`. The isolated web run allows 90 seconds per test, 20 seconds per action or assertion, and one retry. The normal upstream dev-server defaults stay unchanged. Set `AFFINE_SUITE_DIST` to test another app bundle. After building mobile web, use `node packages/frontend/plugin-host/test/local-suite.mjs --mobile --project="Mobile Chrome"`. Both runners avoid port 8080.

The transfer check exercises BlockSuite snapshot and slice transformers with reassigned IDs and counts Yjs updates on deletion. The web fixture also merges three revisions, duplicates the document directly and as a template, and downloads and re-imports a workspace ZIP. It registers a new view after startup and checks it on a new document, in center peek and on the canvas. Search assertions wait for `DocsSearchService` to return the actual block ID.

After `AFFINE_DEVELOPMENT_PLUGINS=true PUBLIC_PATH=/ yarn affine @affine/mobile build`, run `node packages/frontend/plugin-host/test/mobile.mjs` and repeat with `--webkit`. Both runs verify settings, live write permission changes, a sidebar, a command and a Page → Edgeless → Page round trip. The web fixture verifies a plugin shortcut and `onCommand` activation from AFFiNE's own settings keyboard shortcut.

On Linux with Rust, the native build prerequisites, Xvfb and Electron:

```sh
yarn install-electron
CARGO_PROFILE_DEV_DEBUG=0 yarn workspace @affine/native build:debug
yarn workspace @affine/electron build:dev
AFFINE_DEVELOPMENT_PLUGINS=true PUBLIC_PATH=/ yarn affine @affine/electron-renderer build
xvfb-run -a node packages/frontend/plugin-host/test/e2e.mjs --desktop
```

Build the native library **before** the main process. The bundler copies the platform binding. The fixture uses a temporary profile, verifies local plugins are ignored, then exercises the HTTPS installation flow and document, blob, command and settings APIs. For packaging, use the release native build, `yarn workspace @affine/electron generate-assets` and `yarn workspace @affine/electron package`. The icon sources are reproducible with `python3 tools/extensions/icons.py` and Pillow.

## Server checks

These need Docker, and Rust in the version of `rust-toolchain.toml`. Run them as an ordinary user, because one test relies on a folder without write permission. The two containers are only for the tests.

```sh
docker run -d --name affine-check-db -p 127.0.0.1:5432:5432 -e POSTGRES_USER=affine -e POSTGRES_PASSWORD=affine pgvector/pgvector:pg16
docker run -d --name affine-check-redis -p 127.0.0.1:6379:6379 redis:7-alpine
export INVALIDATION_REDIS_URL=redis://localhost:6379/ REDIS_SERVER_HOST=localhost
echo '{"indexer":{"enabled":true,"provider":{"type":"embedded","endpoint":""}}}' > packages/backend/server/config.json

# The server's own module. The database needs a few seconds to start.
until docker exec affine-check-db pg_isready -q -h 127.0.0.1; do sleep 1; done
docker exec affine-check-db createdb -U affine rust
export DATABASE_URL=postgresql://affine:affine@localhost:5432/rust
yarn workspace @affine/server prisma migrate deploy
cargo clippy -p affine_server_native --all-targets --all-features -- -D warnings
cargo test -p affine_server_native -- --test-threads=1
cargo test -p affine_server_native blob_ -- --ignored --test-threads=1

# The server
export DATABASE_URL=postgresql://affine:affine@localhost:5432/affine
yarn workspace @affine/server prisma migrate deploy
yarn workspace @affine/server-native build:debug
export NODE_OPTIONS="--import=$PWD/tools/cli/register.js"
cd packages/backend/server
yarn ava --concurrency 1 --serial --timeout=400s src/__tests__/models/copilot-session.spec.ts src/__tests__/sync/gateway.spec.ts src/__tests__/copilot/{plugin-*,message-withdrawal.*,runtime-boundaries.*,conversation-host.*,capability-runtime.*,request-signal.*}

docker rm -fv affine-check-db affine-check-redis
```

`blob_cleanup_projection_keeps_plugin_files_until_released` is the test that no file of a plugin is deleted. Give `yarn ava` the server tests that AFFiNE changed, too: `git diff --name-only <old commit> <new commit> -- packages/backend/server | grep -E '(spec|e2e)\.ts$'` lists them. The move prints both commits. To start a self-hosted server from this code, build its native module with `AFFINE_COMMUNITY_DEFAULT_PUBLIC_KEY`. Without it, every workspace is read-only.

## Development catalog and proxy

The HTTPS catalog steps apply only to development clients. Deployment clients load their packages with the app.

Publish one reviewed package per ID for the SDK versions supported by the target clients. Preserve the HTTPS path and the `sha256` query parameter. Test the staged catalog against the candidate client before changing the service. Back up the current service, selection volume and catalog for rollback.

After upgrading, install plugins individually, starting with their dependencies. Old switches do not authorize a download. Existing server approvals cover the exact URL, plugin ID and every listed file hash. A different manifest, renderer, worker or asset requires new approval, including updates that keep the same version. Web and mobile web store this decision per account and browser; desktop and Android store it on the device.

Build the marketplace in its own SDK checkout with `npm ci` and `npm run market:build`. Publish `marketplace/catalog` through the marketplace or mount it read-only at `/srv/affine/plugins` with `plugins.nginx.conf` on your HTTPS server. Deploy the app separately. Serve missing files as 404. Restrict changes to trusted administrators. Catalog hashes detect mismatched files; an administrator who can replace the catalog can also replace the hashes. Use the marketplace selection to disable a plugin. On a static server, remove its entry or set `enabled: false` in the published index. Reload after changing accounts.

The HTML response's CSP must permit the app's scripts and styles, `blob:` scripts and workers, WebAssembly, and the same-origin API and WebSocket endpoints. For a private instance start with `connect-src 'self' blob: wss://YOUR-HOST` and add only required origins. Ajv runtime schema compilation requires a CSP that permits dynamic code generation. Test policy changes in report-only mode first. The proxy snippet allows cross-origin reads of public plugin files only. It never grants access to the AFFiNE API.

## Mobile

Use the catalog path from the deployment build above. Retain the same path for any rebuild.

```sh
: "${AFFINE_DEPLOYMENT_PLUGINS:?Select the deployment catalog first}"
for target in ios android mobile; do
  PUBLIC_PATH=/ yarn affine "@affine/$target" build
done
```

Run `yarn cap sync` in the relevant native workspace and use its Xcode or Gradle project. Native builds use `ir.abnoos.betteraffine` and a matching iOS app group. Configure `BETTERAFFINE_TEAM` in Xcode. For signed Android release builds supply `BETTERAFFINE_KEYSTORE`, `BETTERAFFINE_STORE_PASSWORD`, `BETTERAFFINE_KEY_ALIAS`, and `BETTERAFFINE_KEY_PASSWORD` through the build environment. Firebase reporting is optional: to opt in register this application ID and place the fork-owned `google-services.json` in `android/App/app/`. Use the fork's own platform service registrations and signing material.

An optional development build can use a trusted HTTPS server and cache its verified files for offline use. **Disconnect and reload** removes that server from the development client.

The manually dispatched **BetterAFFiNE native checks** workflow builds an arm64 Android debug APK, runs the unit tests, checks the signature and compares the embedded deployment to the selected catalog when an SDK is configured, and keeps the APK for seven days as a CI artifact. Android requires SDK 36, the NDK (`ANDROID_NDK_VERSION` selects the revision), Java 21 and the `aarch64-linux-android` Rust target. The optional `include_ios` job uses `App.xcworkspace`, scheme `App`, Xcode, CocoaPods and the `aarch64-apple-ios-sim` Rust target. The Xcode build phase generates Swift bindings from the simulator library. Neither job publishes or signs a release.

To reproduce the Android check locally:

```sh
export ANDROID_NDK_VERSION=27.0.12077973
rustup target add aarch64-linux-android
"$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" "ndk;$ANDROID_NDK_VERSION" 'platforms;android-36' 'build-tools;36.0.0' 'build-tools;35.0.0'
yarn workspace @affine/android cap sync android
cd packages/frontend/apps/android/App
bash gradlew --no-daemon :app:assembleStableDebug :app:testStableDebugUnitTest
"$ANDROID_HOME/build-tools/36.0.0/apksigner" verify --verbose app/build/outputs/apk/stable/debug/*.apk
"$ANDROID_HOME/build-tools/36.0.0/zipalign" -c -P 16 4 app/build/outputs/apk/stable/debug/*.apk
```

The Rust build script sets the Android shared library's maximum page size to 16 KiB. The native workflow checks both APK alignment and each library's ELF load segments.

By default the Android version name comes from the Android workspace manifest. For an x86-64 emulator install the `x86_64-linux-android` Rust target, set `AFFINE_ANDROID_NATIVE_TARGET=x86_64` and build in a separate output directory or clean the app build outputs when changing ABIs. The debug signing key is local to the build machine.

## Recovery and trust

Renderer extensions can act as the current user. Install only trusted code. Renderer plugins share the application origin and cannot be securely distinguished from each other. Open workspaces cannot install plugins. Older desktop plugin directories remain on disk and are ignored.

Use `?plugins=off` or `--disable-plugins` to diagnose startup. On Windows, macOS and X11, holding Shift while launching the desktop app also starts it in safe mode. The desktop build compiles a one-shot modifier check using `rustc` (Linux requires the X11 development library). On Wayland without XWayland use the flag. The renderer can only detect a fresh Shift event during startup. After repeated failures, the deployment holds the failing revision and offers an explicit retry. A corrected revision gets a fresh start. A synchronous infinite loop requires restarting in safe mode. A plugin that changes the DI graph or schemas needs a reload. Editor contributions changed while a document is open use the reload fallback because forced editor churn retained detached hosts in the pinned app. Workspace and block data survive removal. Device storage belongs to the installing account. Stock AFFiNE cannot preserve plugin metadata through stock snapshot export and skips custom views. Plugins should provide a native text fallback.

Staging includes `AFFiNE-LICENSE.txt` and `AFFiNE-NATIVE-LICENSE.txt`. Before production use or redistribution, review the upstream license, the separate terms for `packages/common/native` and `packages/backend`, the Community Edition exception and third-party notices. These local test builds have not been cleared for redistribution.

For distribution, configure a fork-owned HTTPS `BETTERAFFINE_UPDATE_URL` at build time for the `betteraffine-<buildType>` feed. Automatic updates are off by default. Windows Squirrel requires `BETTERAFFINE_ICON_URL` and a fork-owned signer. For `sign-windows`, set `BETTERAFFINE_CERT_THUMBPRINT` to a certificate in the current user's store, and `BETTERAFFINE_TIMESTAMP_URL` to an HTTPS timestamp service. Run it before making the installers and again with `--installers`. Set `BETTERAFFINE_SIGN_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, and `APPLE_TEAM_ID` for macOS signing and notarization. Never commit signing material.

## SDK and workflow

Keep the tree clean. The **Extension host** workflow on `b00tkitism/hashieh` checks the pinned SDK commit from `b00tkitism/hashieh-extensions` and compares each deployment renderer and native copy with the catalog. It runs separate catalog and recovery fixtures in development mode. Other forks opt in by setting `EXTENSIONS_REPOSITORY` in Actions to their SDK repository's `owner/name`. Set `EXTENSIONS_REF` to select a different revision.

To move to a new AFFiNE, follow [Move to a new AFFiNE](#move-to-a-new-affine). Check the SDK with `npm run upgrade -- ../affine-review`. Only after reviewing differences, use `--write` to regenerate the declarations or `--bump` to update internals engine ranges too. Stable plugins keep their SDK version across AFFiNE upgrades.

If `App.xcodeproj/project.pbxproj` needs a decision, preserve AFFiNE's source list and marketing versions, then apply only the fork's team, app and share-extension identifiers. Check that the `App` and `ShareExtension` entitlements still reference the same group.
