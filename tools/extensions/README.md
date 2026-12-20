# BetterAFFiNE builds

The fork carries three commits: host and workspace registration, integration seams, distribution. The initial base is AFFiNE `11e25dcb3e7f24d3626972a4dcb73e37daf41346` (0.27.5). The 1.2 SDK and five plugins build independently in the `extensions` checkout.

Renderer plugins are supported by default. Set `AFFINE_ENABLE_PLUGINS=false` for a build without plugin execution. Desktop Node execution is off by default, even for an installed plugin declaring `node`. Set `AFFINE_ENABLE_PLUGIN_NODE=true` during the desktop build and packaging only if you intend to run code with OS account privileges. Keep build flags consistent when reusing build output.

API 1.2 accepts plugins pinned to 1.0 or 1.1. `ctx.docs.readBlocks(ws, docId, ids?)` reads detached snapshots from a live document or from local storage without opening a closed note. An unavailable snapshot returns `undefined`. Empty change lists signal whole-document invalidation. Stable plugins can declare contextual commands for the selection toolbar, More, slash menu and mobile sheet. The host resolves the active editor, exposes selection snapshots, and checks write permissions on document mutations. The SDK includes a scaffold and examples. Only plugins using the internal editor and framework interfaces need `engines.affine`.

To package the desktop catalog, build the SDK first and set `AFFINE_PLUGIN_CATALOG` to its **absolute** `catalog` directory when running `yarn workspace @affine/electron package`. The renderer build verifies each file and stages the native entry alongside the renderer in `resources/bundled-plugins`. Omit the variable for a clean build without included extensions. Included plugins can be disabled; their files are updated with the application. In Settings → Plugins, use **Add plugin** for a separate ZIP, local folder or HTTPS ZIP with a SHA-256 digest. Expand a row to inspect permissions, dependencies and commands, or to remove a user installation.

On every supported client, **Settings → Plugins → Add plugin** accepts the
same HTTPS catalog URL. For the complete marketplace feed, paste
`https://<server>/web/plugins/`. An origin alone uses `/plugins/`, which
the marketplace reserves for add-ons. Bundled, installed and deployment
plugins take priority. After reload, approve each plugin you want to run.
Remove a catalog plugin from its details and reinstall it under **Add plugin**.

## Local checks

Use the Node version from `.nvmrc`, Corepack and the checked-in Yarn version. Run from the fork root:

```sh
yarn install --immutable
yarn typecheck
yarn workspace @affine-ext/host typecheck
yarn workspace @affine-ext/host test
node packages/frontend/plugin-host/test/sdk-contract.mjs ../extensions
yarn playwright install chromium webkit
PUBLIC_PATH=/ yarn affine @affine/web build
node packages/frontend/plugin-host/test/e2e.mjs
node packages/frontend/plugin-host/test/catalog-ui.mjs
node packages/frontend/plugin-host/test/transfer.mjs
node packages/frontend/plugin-host/test/local-suite.mjs
```

The last command serves the production bundle at an ephemeral loopback origin. It passes additional arguments to Playwright, e.g. `all-page.spec.ts` or `--workers=1`. The isolated web run allows 90 seconds per test, 20 seconds per action or assertion, and one retry. The normal upstream dev-server defaults stay unchanged. Run this regression suite before staging a catalog or point `AFFINE_SUITE_DIST` to a clean copy of the app bundle. After building mobile web, use `node packages/frontend/plugin-host/test/local-suite.mjs --mobile --project="Mobile Chrome"`. Both runners avoid port 8080.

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

Build the native library **before** the main process. The bundler copies the platform binding. The fixture uses a temporary profile, installs an internals plugin, registers a service override, schema, view and store, and exercises the document, blob, command and settings APIs. For a Node-enabled build, append `--node` to the desktop test to exercise the utility process. For packaging, use the release native build, `yarn workspace @affine/electron generate-assets` and `yarn workspace @affine/electron package`. The icon sources are reproducible with `python3 tools/extensions/icons.py` and Pillow.

## Catalog and proxy

After upgrading, enable network plugins individually in Settings → Plugins, starting with their dependencies. Previous switches do not authorize a download. Approval covers the server origin, plugin ID and every listed file hash. A different manifest, renderer, worker or asset requires new approval, including updates that keep the same version. Web and mobile web store this decision per account and browser; Android stores it on the device. Plugins packaged inside the app are trusted as part of the build.

Build the SDK catalog in its own checkout with `npm ci` and `npm run build`. After building the web app, run:

```sh
AFFINE_PLUGIN_CATALOG=../extensions/catalog node tools/extensions/stage.mjs web
```

Deploy `packages/frontend/apps/web/dist` as the frontend or mount its `plugins` directory read-only at `/srv/affine/plugins`. Include `plugins.nginx.conf` in the same HTTPS virtual host as AFFiNE. Serve missing files as 404, never an SPA fallback. Restrict changes to this directory to trusted administrators. Catalog hashes detect mismatched files; an administrator who can replace the catalog can also replace the hashes. Remove an entry or set `enabled: false` to exclude it for everyone. Browser settings use the authenticated user ID and the device's local storage. Reload after changing accounts.

The HTML response's CSP must permit the app's scripts and styles, `blob:` scripts and workers, WebAssembly, and the same-origin API and WebSocket endpoints. For a private instance start with `connect-src 'self' blob: wss://YOUR-HOST` and add only required origins. Ajv runtime schema compilation requires a CSP that permits dynamic code generation. Test policy changes in report-only mode first. The proxy snippet allows cross-origin reads of public plugin files only. It never grants access to the AFFiNE API.

## Mobile

```sh
for target in ios android mobile; do
  PUBLIC_PATH=/ yarn affine "@affine/$target" build
  AFFINE_PLUGIN_CATALOG=../extensions/catalog node tools/extensions/stage.mjs "$target"
done
```

The staging script verifies each copied file and omits desktop entries and TypeScript declarations. Web and mobile web use `dist/plugins`. iOS and Android use `dist/affine-plugins` because Capacitor replaces `plugins` with Cordova shims during copy and sync. The trusted remote catalog still uses `/plugins/`. Run `yarn cap sync` in the relevant native workspace and use its Xcode or Gradle project. Native builds use `ir.abnoos.betteraffine` and a matching iOS app group. Configure `BETTERAFFINE_TEAM` in Xcode. For signed Android release builds supply `BETTERAFFINE_KEYSTORE`, `BETTERAFFINE_STORE_PASSWORD`, `BETTERAFFINE_KEY_ALIAS`, and `BETTERAFFINE_KEY_PASSWORD` through the build environment. Firebase reporting is optional: to opt in register this application ID and place the fork-owned `google-services.json` in `android/App/app/`. Use the fork's own platform service registrations and signing material.

Only add a trusted server in Plugins settings when your deployment permits downloading executable code. Adding a server discovers its catalog. Approving a plugin gives it access to documents. The client stores the downloaded catalog and files in IndexedDB and uses local object URLs for SDK worker assets. Clear the server field to stop loading remote code. A bundled copy wins on duplicate IDs. Use bundled plugins for store-restricted deployments and remove access to remote catalogs according to the distribution policy.

The manually dispatched **BetterAFFiNE native checks** workflow uses `EXTENSIONS_REPOSITORY` and a chosen SDK revision. It builds an arm64 Android debug APK, runs the unit tests, checks the signature, compares every packaged plugin file with the staged catalog and keeps the APK for seven days as a CI artifact. Android requires SDK 36, the NDK (`ANDROID_NDK_VERSION` selects the revision), Java 21 and the `aarch64-linux-android` Rust target. The optional `include_ios` job uses `App.xcworkspace`, scheme `App`, Xcode, CocoaPods and the `aarch64-apple-ios-sim` Rust target. The Xcode build phase generates Swift bindings from the simulator library. Neither job publishes or signs a release.

To reproduce the Android check locally after staging the catalog:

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

The Rust build script sets the Android shared library's maximum page size to 16 KiB. The native workflow checks both APK alignment and each library's ELF load segments. It also checks the final asset names: Android can transparently unpack and rename `.gz` files, so bundle the original uncompressed data when an extension needs a stable path and digest.

By default the Android version name comes from the Android workspace manifest. For an x86-64 emulator install the `x86_64-linux-android` Rust target, set `AFFINE_ANDROID_NATIVE_TARGET=x86_64` and build in a separate output directory or clean the app build outputs when changing ABIs. The debug signing key is local to the build machine.

## Recovery and trust

Renderer extensions can act as the current user. Node entries run as the OS user in a separate process with a private working directory. This separates crashes; it does not restrict filesystem privileges. Do not install untrusted code. The custom protocol filters paths and request origins; renderer plugins share the application origin and cannot be securely distinguished from each other. Open workspaces cannot install plugins. HTTPS ZIP installs require an independent expected SHA-256. Desktop installs are under `userData/plugins/<id>`, with writable state under `userData/plugins-data/<id>`.

Use `?plugins=off` or `--disable-plugins` to diagnose startup. On Windows, macOS and X11, holding Shift while launching the desktop app also starts it in safe mode. The desktop build compiles a one-shot modifier check using `rustc` (Linux requires the X11 development library). On Wayland without XWayland use the flag; the renderer can only detect a fresh Shift event during startup. After three failed starts, manually enable a plugin in Settings. A synchronous infinite loop requires restarting in safe mode. A plugin that changes the DI graph or schemas needs a reload. Editor contributions changed while a document is open use the reload fallback because forced editor churn retained detached hosts in the pinned app. Workspace and block data survive removal. Device storage belongs to the installing account. Stock AFFiNE cannot preserve plugin metadata through stock snapshot export and skips custom views. Plugins should provide a native text fallback.

Staging includes `AFFiNE-LICENSE.txt` and `AFFiNE-NATIVE-LICENSE.txt`. Before production use or redistribution, review the upstream license, the separate terms for `packages/common/native` and `packages/backend`, the Community Edition exception and third-party notices. These local test builds have not been cleared for redistribution.

For distribution, configure a fork-owned HTTPS `BETTERAFFINE_UPDATE_URL` at build time for the `betteraffine-<buildType>` feed. Automatic updates are off by default. Windows Squirrel requires `BETTERAFFINE_ICON_URL` and a fork-owned signer. For `sign-windows`, set `BETTERAFFINE_CERT_THUMBPRINT` to a certificate in the current user's store, and `BETTERAFFINE_TIMESTAMP_URL` to an HTTPS timestamp service. Run it before making the installers and again with `--installers`. Set `BETTERAFFINE_SIGN_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, and `APPLE_TEAM_ID` for macOS signing and notarization. Never commit signing material.

## Upgrade

Keep the tree clean. The **Extension host** workflow on `b00tkitism/hashieh` checks the pinned SDK commit from `b00tkitism/hashieh-extensions` and compares the staged catalogs with the native copies. Other forks opt in by setting `EXTENSIONS_REPOSITORY` in Actions to their SDK repository's `owner/name`. Set `EXTENSIONS_REF` to select a different revision. The manual native workflow still requires an explicit repository.

The scheduled job rebases a disposable checkout against `canary`. For a release, replace `TARGET` with an existing upstream tag:

```sh
git fetch --tags https://github.com/toeverything/AFFiNE.git "$TARGET"
git branch backup-ext ext
git rebase --onto FETCH_HEAD ext~3 ext
yarn install
yarn affine init
```

Review the diff, resolve conflicts inside their respective commits and repeat the local checks. Run `npm run upgrade -- ../affine` from the SDK checkout. This checks every shared entry point and uses the newly emitted AFFiNE declarations for internals plugins. Only after runtime checks pass, run `npm run upgrade -- ../affine --bump` and refresh the npm lock. Stable plugins retain their existing ranges. Keep fixes in the corresponding original commit using fixup commits followed by an autosquash rebase. Verify `git rev-list --count "$TARGET"..ext` returns `3` for an annotated tag.

The local rehearsal covered `v0.27.5-beta.5` → `v0.27.5-beta.6` → `11e25dc`. A version bump next to the bundle IDs conflicted in the distribution commit. In `App.xcodeproj/project.pbxproj`, preserve the incoming source list and marketing versions, then apply only the fork's team, app and share-extension identifiers. Check the `App` and `ShareExtension` entitlements still reference the same group. Verify the resulting tree and run the host suite at each step. This exercise must be repeated on the next release tag when available.
