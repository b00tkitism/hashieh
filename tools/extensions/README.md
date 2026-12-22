# BetterAFFiNE builds

The fork starts with three commits: host and workspace registration, integration seams, distribution. Later published fixes are added after them, and history is never rewritten. V12 targets AFFiNE `168c75c38729bb73abfbfbdeee5a1148ff34b978` (0.27.5). SDK 1.0.0, the test kit and all seven stable plugins build independently in the `extensions` checkout.

V12 ships with the renderer host and zero plugins. Set `AFFINE_ENABLE_PLUGINS=false` for a build without plugin execution. Previous catalog and Node build flags have no effect. Desktop packages omit the utility process, plugin protocol and local installer.

Every plugin must declare `"sdkVersion": "1.0.0"`. Each package has its own release version. Keep upstream-specific code in the host adapters for selections, local snapshots, transactions, presence, custom schemas and Edgeless. Schema registration runs synchronously in `configure` before the application import. `activate` runs after first render. Keep the host and CLI shared module tables in sync; duplicate module instances can break editor behavior even when the code typechecks.

On every supported client, **Settings → Plugins → Add plugin** accepts the
same HTTPS catalog URL. For the complete marketplace feed, paste
`https://<server>/web/plugins/`. An origin alone uses `/plugins/`, an alias
for the same catalog on the marketplace server. After reload, return to Plugins
and choose **Install** under **Available from server** for each plugin you want.
Remove a catalog plugin from its details and reinstall it under **Add plugin**.

## Rehearse an upgrade

From the root of a clean, full checkout on the release branch, use Python 3.10+:

```sh
python3 -B packages/frontend/plugin-host/upgrade.py
```

This resolves upstream `canary` to a commit and replays every fork commit, in order, in a temporary local clone. It finds the current upstream base from the commit that added the host, so later fixes do not move it. It lists paths changed on both sides, verifies the boundaries of the first three commits, checks the diff and prints a JSON report. Review the overlap, including automatically merged files. Two conflicts are resolved automatically: disjoint numeric version and branding lines in the Xcode project, and the generated translation percentages, which are recalculated from the merged translation files. Any other unresolved conflict stops the command and reports the affected stage and paths. The original checkout stays on its current commit.

Use `refs/tags/<name>` to test a specific release, pass the reported commit ID to repeat the run, or use `--current-base` to check the release on the upstream commit it already uses. Append `--branch ext-upgrade-review` to retain the result on a fresh local branch. Run the checks below in a worktree of that branch. Pushing the reviewed branch to the personal fork runs the **Extension host** workflow. Each scheduled or manually targeted run builds the same pinned upstream tree across all jobs. GitHub only schedules workflows on the default branch and requires a workflow on that branch to enable manual dispatch. The upgrade tool never pushes or deploys.

## Local checks

Use the Node version from `.nvmrc`, Corepack and the checked-in Yarn version. Run from the fork root:

```sh
yarn install --immutable
yarn typecheck
yarn workspace @affine-ext/host typecheck
yarn workspace @affine-ext/host test
node packages/frontend/plugin-host/test/sdk-contract.mjs ../extensions
npm --prefix ../extensions run test:host -- ../affine
npm --prefix ../extensions run test:kit -- ../affine
npm --prefix ../extensions run upgrade -- ../affine
yarn playwright install chromium webkit
PUBLIC_PATH=/ yarn affine @affine/web build
npm --prefix ../extensions run test:native -- ../affine
npm --prefix ../extensions run test:native -- ../affine --webkit
node packages/frontend/plugin-host/test/e2e.mjs
node packages/frontend/plugin-host/test/catalog-ui.mjs
node packages/frontend/plugin-host/test/transfer.mjs
node packages/frontend/plugin-host/test/local-suite.mjs
```

The SDK commands assume sibling `affine` and `extensions` checkouts with dependencies installed. The SDK upgrade check is read-only by default. Review declaration drift and shared module identity before regenerating anything. The workflow pins the external SDK separately.

The last command serves the production bundle at an ephemeral loopback origin. It passes additional arguments to Playwright, e.g. `all-page.spec.ts` or `--workers=1`. The isolated web run allows 90 seconds per test, 20 seconds per action or assertion, and one retry. The normal upstream dev-server defaults stay unchanged. Set `AFFINE_SUITE_DIST` to test another app bundle. After building mobile web, use `node packages/frontend/plugin-host/test/local-suite.mjs --mobile --project="Mobile Chrome"`. Both runners avoid port 8080.

The transfer check exercises BlockSuite snapshot and slice transformers with reassigned IDs and counts Yjs updates on deletion. The web fixture also merges three revisions, duplicates the document directly and as a template, and downloads and re-imports a workspace ZIP. It registers a new view after startup and checks it on a new document, in center peek and on the canvas. Search assertions wait for `DocsSearchService` to return the actual block ID.

After `PUBLIC_PATH=/ yarn affine @affine/mobile build`, run `node packages/frontend/plugin-host/test/mobile.mjs` and repeat with `--webkit`. Both runs verify settings, live write permission changes, a sidebar, a command and a Page → Edgeless → Page round trip. The web fixture verifies a plugin shortcut and `onCommand` activation from AFFiNE's own settings keyboard shortcut.

On Linux with Rust, the native build prerequisites, Xvfb and Electron:

```sh
yarn install-electron
CARGO_PROFILE_DEV_DEBUG=0 yarn workspace @affine/native build:debug
yarn workspace @affine/electron build:dev
PUBLIC_PATH=/ yarn affine @affine/electron-renderer build
xvfb-run -a node packages/frontend/plugin-host/test/e2e.mjs --desktop
```

Build the native library **before** the main process. The bundler copies the platform binding. The fixture uses a temporary profile, verifies local plugins are ignored, then exercises the HTTPS installation flow and document, blob, command and settings APIs. For packaging, use the release native build, `yarn workspace @affine/electron generate-assets` and `yarn workspace @affine/electron package`. The icon sources are reproducible with `python3 tools/extensions/icons.py` and Pillow.

## Catalog and proxy

Publish one reviewed SDK 1.0.0 package per ID. Preserve the HTTPS path and the `sha256` query parameter. Test the staged catalog against the candidate client before changing the service. Back up the current service, selection volume and catalog for rollback.

After upgrading, install plugins individually, starting with their dependencies. Old switches do not authorize a download. Existing server approvals cover the exact URL, plugin ID and every listed file hash. A different manifest, renderer, worker or asset requires new approval, including updates that keep the same version. Web and mobile web store this decision per account and browser; desktop and Android store it on the device.

Build the marketplace in its own SDK checkout with `npm ci` and `npm run market:build`. Publish `marketplace/catalog` through the marketplace or mount it read-only at `/srv/affine/plugins` with `plugins.nginx.conf` on your HTTPS server. Deploy the app separately. Serve missing files as 404. Restrict changes to trusted administrators. Catalog hashes detect mismatched files; an administrator who can replace the catalog can also replace the hashes. Use the marketplace selection to disable a plugin. On a static server, remove its entry or set `enabled: false` in the published index. Reload after changing accounts.

The HTML response's CSP must permit the app's scripts and styles, `blob:` scripts and workers, WebAssembly, and the same-origin API and WebSocket endpoints. For a private instance start with `connect-src 'self' blob: wss://YOUR-HOST` and add only required origins. Ajv runtime schema compilation requires a CSP that permits dynamic code generation. Test policy changes in report-only mode first. The proxy snippet allows cross-origin reads of public plugin files only. It never grants access to the AFFiNE API.

## Mobile

```sh
for target in ios android mobile; do
  PUBLIC_PATH=/ yarn affine "@affine/$target" build
done
```

Run `yarn cap sync` in the relevant native workspace and use its Xcode or Gradle project. Native builds use `ir.abnoos.betteraffine` and a matching iOS app group. Configure `BETTERAFFINE_TEAM` in Xcode. For signed Android release builds supply `BETTERAFFINE_KEYSTORE`, `BETTERAFFINE_STORE_PASSWORD`, `BETTERAFFINE_KEY_ALIAS`, and `BETTERAFFINE_KEY_PASSWORD` through the build environment. Firebase reporting is optional: to opt in register this application ID and place the fork-owned `google-services.json` in `android/App/app/`. Use the fork's own platform service registrations and signing material.

Only add a trusted server when your deployment permits downloading executable code. The client stores the catalog and verified files in IndexedDB for offline use. Choose **Disconnect and reload** to stop using this catalog. Disable plugin execution for distribution channels that prohibit remote code.

The manually dispatched **BetterAFFiNE native checks** workflow builds an arm64 Android debug APK, runs the unit tests, checks the signature and absence of bundled plugins, and keeps the APK for seven days as a CI artifact. Android requires SDK 36, the NDK (`ANDROID_NDK_VERSION` selects the revision), Java 21 and the `aarch64-linux-android` Rust target. The optional `include_ios` job uses `App.xcworkspace`, scheme `App`, Xcode, CocoaPods and the `aarch64-apple-ios-sim` Rust target. The Xcode build phase generates Swift bindings from the simulator library. Neither job publishes or signs a release.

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

Use `?plugins=off` or `--disable-plugins` to diagnose startup. On Windows, macOS and X11, holding Shift while launching the desktop app also starts it in safe mode. The desktop build compiles a one-shot modifier check using `rustc` (Linux requires the X11 development library). On Wayland without XWayland use the flag; the renderer can only detect a fresh Shift event during startup. After three failed starts, manually enable a plugin in Settings. A synchronous infinite loop requires restarting in safe mode. A plugin that changes the DI graph or schemas needs a reload. Editor contributions changed while a document is open use the reload fallback because forced editor churn retained detached hosts in the pinned app. Workspace and block data survive removal. Device storage belongs to the installing account. Stock AFFiNE cannot preserve plugin metadata through stock snapshot export and skips custom views. Plugins should provide a native text fallback.

Staging includes `AFFiNE-LICENSE.txt` and `AFFiNE-NATIVE-LICENSE.txt`. Before production use or redistribution, review the upstream license, the separate terms for `packages/common/native` and `packages/backend`, the Community Edition exception and third-party notices. These local test builds have not been cleared for redistribution.

For distribution, configure a fork-owned HTTPS `BETTERAFFINE_UPDATE_URL` at build time for the `betteraffine-<buildType>` feed. Automatic updates are off by default. Windows Squirrel requires `BETTERAFFINE_ICON_URL` and a fork-owned signer. For `sign-windows`, set `BETTERAFFINE_CERT_THUMBPRINT` to a certificate in the current user's store, and `BETTERAFFINE_TIMESTAMP_URL` to an HTTPS timestamp service. Run it before making the installers and again with `--installers`. Set `BETTERAFFINE_SIGN_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, and `APPLE_TEAM_ID` for macOS signing and notarization. Never commit signing material.

## Upgrade

Keep the tree clean. The **Extension host** workflow on `b00tkitism/hashieh` checks the pinned SDK commit from `b00tkitism/hashieh-extensions` and verifies that no plugins are bundled in the native copies. Other forks opt in by setting `EXTENSIONS_REPOSITORY` in Actions to their SDK repository's `owner/name`. Set `EXTENSIONS_REF` to select a different revision.

Use [Rehearse an upgrade](#rehearse-an-upgrade) to pin the target and create a local candidate. For example:

```sh
python3 -B packages/frontend/plugin-host/upgrade.py canary --branch ext-upgrade-review
git worktree add ../affine-review ext-upgrade-review
```

In the new worktree run the local checks above. Point the SDK check at it with `npm run upgrade -- ../affine-review`. Only after reviewing differences, use `--write` to regenerate the declarations or `--bump` to update internals engine ranges too. Stable plugins keep their SDK version across AFFiNE upgrades. Add further fixes as new commits after the published ones. The report lists each source commit, so check that the candidate has one commit for each above the reported target. A failed replay leaves the source checkout intact; resolve conflicts on a disposable branch before rerunning the suite.

If the distribution commit conflicts in `App.xcodeproj/project.pbxproj`, preserve the incoming source list and marketing versions, then apply only the fork's team, app and share-extension identifiers. Check that the `App` and `ShareExtension` entitlements still reference the same group. Verify the resulting tree and run the host suite at each step.
