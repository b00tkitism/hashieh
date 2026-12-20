# Plugin host

The host runs trusted ES modules in the renderer. A plugin needs a manifest
and a renderer module. It can contribute commands, settings and editor
extensions without being a dependency of the application.

BetterAFFiNE enables the renderer host by default. To build without it, set
`AFFINE_ENABLE_PLUGINS=false` for the whole build. Desktop Node execution
requires a separate `AFFINE_ENABLE_PLUGIN_NODE=true` at build time.
The five bundled plugins and optional Knowledge graph work without Node.
Renderer plugins share the application's privileges, including access to
documents. Only approve code you trust.

`ctx.docs.list` and `ctx.search.query` exclude notes in Trash. Moving a
note to Trash invalidates its handles and snapshots without deleting the
note or its plugin data. Restoring it makes it available again through a
new handle. Both changes emit a document invalidation via `onDidChange`.

`ctx.docs.readBlocks(workspace, docId, ids, { textRuns: true })` returns
detached text runs alongside each block's plain text, including for closed
notes in local storage. Pass `undefined` for `ids` to read the whole note.
Non-rich blocks return an empty array. The default omits `textRuns`.
Earlier 1.2 hosts ignore the option, so check for the field before using it.

## Try a plugin

This example counts words in a text selection or the current document.
It needs no SDK, build step or permissions to write to the workspace.

Create `org.example.words/affine-plugin.json`:

```json
{
  "id": "org.example.words",
  "name": "Word count",
  "description": "Count words in the current selection or document.",
  "version": "1.0.0",
  "apiVersion": "^1.2.0",
  "tier": "stable",
  "platforms": ["desktop", "web", "mobile"],
  "main": "dist/renderer.js",
  "contributes": {
    "commands": [
      {
        "id": "org.example.words.count",
        "title": "Count words",
        "keybinding": "$mod+Shift+KeyY",
        "editor": {
          "surfaces": ["toolbar", "mobile"],
          "selection": "text"
        }
      }
    ]
  }
}
```

Create `org.example.words/dist/renderer.js`:

```js
export function activate(ctx) {
  const words = new Intl.Segmenter(undefined, { granularity: 'word' });
  ctx.commands.register('org.example.words.count', async target => {
    const doc = await ctx.docs.current();
    if (!doc) {
      ctx.ui.notify('Open a document first.');
      return;
    }
    const ranges = target ? [target] : ctx.selection.getAll();
    const text = ranges.some(range => range.length > 0)
      ? ranges.map(range => range.selected).join('\n')
      : doc
          .blocks()
          .map(block => block.text)
          .join('\n');
    let count = 0;
    for (const part of words.segment(text)) {
      if (part.isWordLike) {
        count++;
      }
    }
    ctx.ui.notify(`Words: ${count}`);
  });
}
```

- **Desktop:** In Settings → Plugins, click **Add plugin** → **Choose folder**.
  Select `org.example.words`, click **Install plugin**, then review the
  confirmation before approving the installation. ZIPs should
  contain the manifest at their root. HTTPS downloads require a SHA-256
  digest supplied separately.
- **Web or mobile web:** Build from the repository root, for example
  `PUBLIC_PATH=/ yarn affine @affine/web build`.
  Put the folder under `packages/frontend/apps/web/dist/plugins/` and
  create `plugins/index.json` in that build. From `dist/plugins` run:

  ```sh
  node --input-type=module <<'JS'
  import { createHash } from 'node:crypto';
  import { readFileSync, writeFileSync } from 'node:fs';
  const id = 'org.example.words';
  const files = {};
  for (const file of ['affine-plugin.json', 'dist/renderer.js']) {
    files[file] = createHash('sha256').update(readFileSync(`${id}/${file}`)).digest('hex');
  }
  writeFileSync('index.json', JSON.stringify([{ id, files }]));
  JS
  ```

  Serve `dist` on localhost with a fallback to `index.html` for app
  routes. For a standalone demo, serve `{"user":null}` at
  `/api/auth/session`. Open **Settings → Plugins**, enable Word count and
  confirm the origin and plugin ID. Only a development build on localhost
  or 127.0.0.1 with `?plugins=dev` accepts a simple array of IDs.

Open a document and press Ctrl+Shift+Y (Cmd+Shift+Y on macOS). Select
text across multiple blocks and use the shortcut again to count just
that selection. For a selection in one block, you can also choose
**Count words** in the toolbar.
Disable the plugin in Settings and confirm the command disappears.

## Publishing a catalog

For distribution, use an array of `{ id, version, files }` entries in
`index.json`. `files` maps relative paths to lowercase SHA-256 hex
digests. Include the manifest, renderer and every asset the plugin uses.
Bundle the renderer into one ES module: the host imports the verified
bytes from a blob URL. Use `ctx.assetUrl()` for files under `assets/`
and `ctx.createWorker('dist/worker.js')` for a worker.
Catalog limits are 2 MiB and 256 entries. Staging and desktop installation
allow up to 4,096 files totaling 128 MiB, with up to 256 KiB for the
manifest and 32 MiB for any other file. The same byte limits apply to
decoded downloads, including files read from the offline cache.

The host fetches the catalog and manifests first. It waits for approval
before downloading a network plugin's settings schema, styles, workers,
assets or renderer. Settings shows why a plugin cannot run on this client
before asking for trust. Enable dependencies first. The host checks eligibility
again before saving each approval. The confirmation
shows the server origin, plugin ID, version, declared capabilities and
a fingerprint of the plugin URL and sorted file hashes. An old enabled
switch alone never approves network code. Changing any listed file, including
the manifest, requires fresh approval even if the version stays the same.
Returning to the identical approved files on the same origin restores the
previous decision unless you disabled the plugin. Desktop installations
and native bundles use their own installation and update policies.

On desktop, web, mobile web and Android, open **Settings → Plugins → Add
plugin**. Paste an HTTPS catalog directory or its `index.json` URL and choose
**Save and reload**. A bare origin selects `/plugins/` for compatibility.
For example, `https://example.org/web/plugins/` lets all four clients use
the same marketplace feed. The additional catalog never replaces a plugin
already present in the app, a desktop installation or a deployment catalog.
Even on desktop, catalog plugins run only in the renderer.

Expand a plugin to **Remove** it. This disables its dependents, clears its
device preferences and hides it until you choose **Add plugin → Reinstall**.
Reinstalling requires fresh approval. Document metadata survives removal.
**Disconnect and reload** stops using the additional catalog but preserves
individual preferences for reconnecting to the same files.

Web and mobile web read `/plugins/index.json` on startup. After discovery
they check `/api/auth/session` before reading the account's additional
catalog URL and check again after fetching that catalog. If the
lookup fails, plugins stay unloaded until a successful reload. Before
activation the host subscribes to account changes and checks whether the
session changed during startup. A confirmed change triggers a reload.
Deployments can replace the catalog without rebuilding the app. A new catalog
takes effect on reload. Android reads `/affine-plugins/index.json` in the
app. Desktop and Android save the additional catalog in the device profile.
The server must allow cross-origin GET requests without credentials.
Additional catalogs cache verified assets in IndexedDB for offline use.
When the catalog is unreachable, the host rechecks cached files against
their digests before loading them. Web and mobile web still require a
successful session check. A catalog returning HTTP 404 or 410 stays
withdrawn on the next offline startup.
An HTTP 404 or 410 for the catalog replaces the cached index. A later
offline start cannot reactivate entries from the withdrawn catalog.
Hashes check file integrity against the catalog; they do not establish
the identity of the publisher.

To include plugins in a build, use these commands from the repository
root. Build and stage only the targets you need:

```sh
export AFFINE_PLUGIN_CATALOG=/absolute/path/to/catalog
PUBLIC_PATH=/ yarn affine @affine/web build
PUBLIC_PATH=/ yarn affine @affine/mobile build
PUBLIC_PATH=/ yarn affine @affine/android build
yarn workspace @affine/android cap copy android
```

The app build stages the catalog after checking the input. To refresh
an existing build, run `node tools/extensions/stage.mjs web mobile android`
before copying assets into Android. See the [fork build instructions](../../../tools/extensions/README.md)
for desktop packaging.
Leave `AFFINE_PLUGIN_CATALOG` unset to package the desktop app without
bundled plugins.
Desktop builds with plugin support require Rust 2024 edition support and,
on Linux, X11 development headers and libraries for the Shift key check.

Use `?plugins=off` on the web or `--disable-plugins` on desktop to start
without loading plugins. Desktop also checks Shift at startup where the
window system supports it.

## Startup and teardown

1. The application entry point awaits `bootPluginHost()` before importing
   `./app`. `startup.ts` handles safe mode and account selection. `catalog.ts`
   loads the manifests and checks catalog-provided hashes.
2. `Host.load()` resolves platform, version and dependency constraints before
   importing eligible plugins. `ExtensionRegistry` accepts framework hooks
   and block schemas only during synchronous `configure()`. Each plugin's
   setup runs on a draft registry so a thrown error discards its changes.
3. After the first render, `PluginStartup` connects workspace events and
   reconciles the session before starting the host. Commands cannot
   activate plugins while this check is pending or unavailable.
   Concurrent callers share the same activation promise.
   `context.ts` assembles the stable API and adds the framework and editor
   adapters for plugins declaring the internals tier.
4. Disabling a plugin disposes dependents first. Each `Lifetime` aborts its
   signal, then disposes subscriptions in reverse order. A fresh activation
   gets a new lifetime. Changes to startup registrations require a reload.
   Editor contributions also request a reload when an editor is mounted;
   repeated forced remounts retain detached editor hosts.

## Choosing an API

Start with `tier: "stable"`. `src/manifest.ts` defines the accepted
manifest fields. The host checks semver ranges and dependencies before
loading code. Keep module evaluation free of side effects: execution of
`activate(ctx)` can wait for a command or a declared activation event.

| Task                                              | API                                                                        |
| ------------------------------------------------- | -------------------------------------------------------------------------- |
| Register a command or change its contextual label | `ctx.commands.register`, `ctx.commands.present`                            |
| Read and restore editor selections                | `ctx.selection.getAll`, `ctx.selection.set`                                |
| Read an unopened note or navigate to a block      | `ctx.docs.readBlocks`, `ctx.docs.open`                                     |
| Observe workspace and document changes            | `ctx.workspaces.onDidOpen`, `ctx.docs.onDidChange`                         |
| Edit text or structure                            | `doc.replaceText`, `doc.formatText`, `doc.insertBlock`, `doc.moveBlock`    |
| Store JSON on a block                             | `doc.ext(blockId)` inside `doc.transact` for writes                        |
| Provide UI                                        | `ctx.ui.slots.register`, `ctx.ui.openPanel`, `ctx.ui.registerBlockMarkers` |
| Search or contribute text for indexing            | `ctx.search.query`, `ctx.search.registerContentProvider`                   |
| Access another plugin's activation result         | `ctx.plugins.exports` for a declared dependency                            |
| Release resources                                 | `ctx.onDispose`, `ctx.signal`                                              |

Declare `workspace.write` for document and workspace mutations, `storage`
for device, workspace and blob storage, `net` for `ctx.net.fetch`, and
`node` for a desktop `dist/node.js` entry.
Settings use a JSON schema referenced by `contributes.settings.$ref`.
Available slot names are `app.sidebar`, `doc.sidebar`, `settings` and
`viewer.pdf.overlay`. A slot mount receives an element and props. Slot and
panel mounts must synchronously return an object with a `dispose()` method.

Use `tier: "internals"` only for features such as adding a BlockSuite
schema or overriding a framework service. Declare the supported app
range in `engines.affine` and use the shared modules provided to
`configure`. See `test/fixtures/matrix.mjs` for a working example.

## Data and trust boundaries

- `WorkspaceBinding` tracks the active workspace, write permissions, editor
  and Yjs undo managers. `data.ts` exposes document handles. `read-blocks.ts`
  can read a closed note from local storage without opening an editor.
  Removing a document invalidates its handles and subscriptions even when
  its replacement has the same ID.
- Use `DocHandle.transact` for writes. Mutations check the live permission
  and workspace identity. Yjs groups changes for undo; exceptions do not
  roll back mutations already applied.
- Workspace ZIP imports, exports and document duplication preserve the
  `pluginData` of ordinary blocks even in builds without plugins and in safe mode.
  An archive containing this data includes a recovery note for older
  readers. These readers import the documents without their plugin data.
  Keep the original ZIP and import it again with a compatible reader;
  upgrading alone cannot recover the missing data. Current readers skip
  the note.
  Custom block types still need their schemas to be installed.
- Search providers send partial results after 60 ms. For the next 10 seconds,
  late text schedules another pass for that document. The indexer rebuilds rows
  containing plugin text on restart so removing a provider or switching
  to a build without plugins clears its search matches without editing the note.
  A renderer that misses the 2.5-second response deadline is disconnected
  and the worker queues a rebuild. Old matches can remain until it finishes.
- `shared.ts` supplies the exact instances used by AFFiNE. Bundling another
  copy of Yjs, Lit, Signals or the DI runtime can break identity checks.
- Capabilities guard host APIs. Renderer plugins run with the page's
  privileges. A desktop node entry runs in an Electron utility process
  with the user's OS permissions. Install only reviewed code.

### Desktop access

By default, the main process denies Node grants and the package excludes
the runner. `ctx.node` is undefined even when a manifest declares a Node
entry. In builds that opt in, only a desktop plugin with both `node`
and the matching capability receives a port.

The app tab takes the plugin bridge once, before importing any plugin.
The isolated preload keeps the IPC grants and returns a bound port for
each Node entry. `ctx.node` uses that port; callers cannot select another
plugin by ID. The main process checks the frame, installation and Node
permission. Navigation revokes the page's grants. All renderer plugins
still share a JavaScript environment. Treat them as trusted app code and
keep `ctx.node` private, including in plugin exports.

When replacing or removing a plugin, the main process blocks new calls,
waits for the utility process to exit and then changes the files. If the
worker fails to exit within five seconds, the files stay in place.
Other open tabs must reload to use the replacement, even if its version
number stayed the same.

## Checks

Run `yarn workspace @affine-ext/host test` from the repository root.
After `yarn typecheck`, run `yarn workspace @affine-ext/host typecheck`.
The separate type check uses the declarations generated for core because
the renderer adapter also consumes core services.

With the corresponding builds and Playwright browsers installed,
run these from the repository root. Tests use temporary profiles and
local fixtures. The desktop check needs the native module, Electron main
process build, renderer build and a display.
For builds with `AFFINE_ENABLE_PLUGINS=false`, pass `--disabled` to either
`e2e.mjs` command. For a desktop build with Node enabled, pass `--desktop --node`.

```sh
node packages/frontend/plugin-host/test/transfer.mjs
node packages/frontend/plugin-host/test/e2e.mjs
node packages/frontend/plugin-host/test/e2e.mjs --desktop
node packages/frontend/plugin-host/test/mobile.mjs
node packages/frontend/plugin-host/test/mobile.mjs --webkit
```
