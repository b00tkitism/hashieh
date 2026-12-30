# Plugin host

The host runs trusted ES modules in the renderer. A plugin needs a manifest
and a renderer module. It can contribute commands, settings and editor
extensions without being a dependency of the application.

BetterAFFiNE enables the renderer host by default. The operator sets
`AFFINE_DEPLOYMENT_PLUGINS` to the absolute path of a reviewed SDK catalog
directory at build time. The app supplies compatible packages to everyone on
that platform. A build without a catalog has no installed packages. Set
`AFFINE_ENABLE_PLUGINS=false` to turn off execution. See the
[deployment commands](../../../tools/extensions/README.md#build-the-clients-for-a-deployment)
for assembly and verification.

Deployed clients have no plugin manager. They ignore saved installation
decisions, server addresses and developer URLs. Named settings sections for
individual features can still appear. Use **Review access** in the command
palette or the mobile tools sheet to change personal permissions or remove a
global shortcut. Workspace policies and sensitive action confirmations still
apply. Shipped packages have their own consent records. Replacing a manual
install requires fresh review of its cloud record enrollment because the
package digest includes the source.

Renderer packages share the application's privileges, including access to
documents. Ship only code you trust. Local folders, ZIPs and old bundled files
are ignored.

The manual catalog, installation, update and authoring instructions below
apply only to a separate development build. Unset `AFFINE_DEPLOYMENT_PLUGINS`
and build with `AFFINE_DEVELOPMENT_PLUGINS=true` for those workflows.

`ctx.docs.list` and `ctx.search.query` exclude notes in Trash. Moving a
note to Trash invalidates its handles and snapshots without deleting the
note or its plugin data. Restoring it makes it available again through a
new handle. Both changes emit a document invalidation via `onDidChange`.

## Credentials and sign-in

`ctx.secrets` keeps values by plugin and account, outside settings, exports and
logs. Desktop encrypts them with Electron `safeStorage` in
`plugin-secrets.json`, and Android with a Keystore key for each value. Web, iOS
and Linux without a keyring use an unencrypted IndexedDB database. When the
keyring returns, the host moves the values into the encrypted file. Removing a
plugin deletes its secrets. Other plugins run with the same privileges, so this
is no barrier between them.

The Electron and Capacitor bridges log simple arguments in development. Send
secrets only as one request object, and never add its value to an error.

`ctx.auth.authorize` adds `state` and PKCE and waits for the provider's answer:

- **Web:** the static page `core/public/plugin-callback.html` passes the answer
  to the waiting tab over a BroadcastChannel and removes it from the address.
- **Desktop and mobile:** `<scheme>://plugin/<id>/callback`. The app's link
  handler gives it to the host and never opens it as a page. The host keeps
  answers in memory for 15 minutes, for an app or tab that is still starting.

A sign-in that outlives its page is saved with its PKCE verifier beside the
secrets. `onDidResume` gets the answer only while the account that started the
sign-in is active. Until then, and after its handler is disposed, the answer
waits. Expired sign-ins are deleted when the plugin starts for their account.

The page that runs a sign-in holds a Web Lock until the saved sign-in is
deleted. Other tabs with a handler wait for that lock, so one of them takes over
when the page closes. A server without HTTPS has no locks. There every tab waits
for the answer, and deleting the saved sign-in decides who gets it; the page that
started it goes first.

The active account can change while a plugin exchanges a code or refreshes a
token. `AuthorizeResult.secrets` and `ctx.secrets.pin()` keep writing to the
account they began with.

## AI integration candidate

The SDK exposes separately approved generation and
chat-tool capabilities. The host binds requests to the account, workspace,
document and exact installed revision. Tools expose bounded JSON schemas.
Their handlers read through a context of their own. Until a handler first awaits
something, the host also denies it storage, writes, commands, AI and the network
through the plugin's normal context and through the exports of other plugins.
After that it looks like any other work of its plugin, which goes on for the user
meanwhile. Plugins remain trusted renderer code, not sandboxed code.

Proposed edits are inert until the user confirms in the host review dialog.
Text replacements and native Edgeless shapes/connectors are fully staged and
validated before a single synchronous Yjs transaction. Preparation uses the
generic `SurfaceBlockModel.createElementData` seam: it returns a detached native
Y.Map without running editing middleware or registering a live model. Temporary
models are disposed and decorator state is restored on failure. Inserting the
prepared maps later invokes normal native observers. Do not replace staging
with a loop of `addElement` calls. A callback that throws inside
`DocHandle.transact` leaves nothing behind, but writes that bypass it stay.

Unit and browser-fixture evidence is not complete application qualification.
Live provider/chat tests, mobile integration and combined release/upgrade gates
remain required before shipping this candidate.

`ctx.docs.readBlocks(workspace, docId, ids, { textRuns: true })` returns
detached text runs alongside each block's plain text, including for closed
notes in local storage. Pass `undefined` for `ids` to read the whole note.
Non-rich blocks return an empty array. The default omits `textRuns`.
Earlier 1.2 hosts ignore the option, so check for the field before using it.

## Try a plugin

Use a development build for this example. The deployment build accepts packages only at build time.

This example counts words in a text selection or the current document.
It needs no SDK, build step or permissions to write to the workspace.

Create `org.example.words/affine-plugin.json`:

```json
{
  "id": "org.example.words",
  "name": "Word count",
  "description": "Count words in the current selection or document.",
  "version": "1.0.0",
  "sdkVersion": "1.0.0",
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
          "surfaces": ["toolbar", "mobile"]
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

Place `org.example.words` in a dedicated catalog directory on your
HTTPS server. From the directory containing `org.example.words`, run:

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

Open **Settings → Plugins → Add plugin**. Paste the HTTPS URL of
`index.json`, choose **Save and reload**, then return to Plugins.
Choose **Install** beside Word count and review the confirmation.

If the server that you use has a catalog at `/plugins/`, the plugin settings offer
it with one button, as long as no other catalog is connected.

Open a document and press Ctrl+Shift+Y (Cmd+Shift+Y on macOS). Select
text across multiple blocks and use the shortcut again to count just
that selection. For a selection in one block, you can also choose
**Count words** in the toolbar.
Disable the plugin in Settings and confirm the command disappears.

## Developer mode

Developer mode loads a plugin from a server on the same device, so that an
author needs no HTTPS server and no new approval for each edit. It is off by
default. Run `hashieh-plugin dev --serve` in the plugin's folder, paste the
printed address under **Settings → Plugins → Add plugin → Developer mode**,
choose **Connect** and confirm.

- Only `http://localhost`, `http://127.0.0.1` and `http://[::1]` are accepted,
  and only here. Every other catalog still needs HTTPS.
- The choice is saved per account and device, never synced. A banner stays on
  screen while the mode is on, with **Leave developer mode**.
- Approval is bound to the address and to each plugin ID that was confirmed.
  A new build runs without asking while its tier, capabilities, hosts, AI
  actions and dependencies are within what was approved. Anything more, or a new
  ID on the server, waits for **Review**, also when the page starts. A new
  plugin that is left unticked there, or answered with **Don't ask again**, is
  not offered again until you connect again. For an approved plugin, **Don't ask
  again** refuses the access that it asked for, until a build asks for something
  else. The approved build runs until the page loads again. After that the
  installed version runs, or the plugin is off if there is none. If the refused
  build was already waiting when the page loaded, the page reloads at once to
  bring the installed version back. Closing the dialog, or loading other plugins
  without it, decides nothing about an approved plugin, so it is asked for
  again.
- A developer build that was loaded replaces the installed plugin with the same
  ID and uses its settings, secrets and local data. Until then, or if it was
  left out or refused, the installed version keeps running. The normal approval, saved files and
  publisher key are never written, so leaving the mode brings the installed
  version back. Data that a build has already converted stays converted: a
  higher local storage version keeps the older build from opening it.
- The host reads `revision.json` every second (every five in a hidden tab). A
  plugin without `configure`, blocks, inline attributes or running dependents is
  swapped in place, and so is one that is off and was never loaded, whatever it
  contributes. Otherwise, and for the first `internals` build of a page, the page
  reloads once unsaved plugin work is done. If you keep that work instead, the
  next build asks again.
- Activation may take ten minutes, so breakpoints work, and failed starts do
  not switch a developer build off. A crash that takes the page down still does.
- If the server does not answer at startup, the installed versions run, and the
  page reloads when the server is back.

Chromium lets a secure page reach this device only with the local network
permission; **Connect** waits a minute for the user's answer.
`test/developer-mode-browser.mjs` checks the whole loop there against the SDK's
`dev --serve`. For Android, forward the port with
`adb reverse tcp:8791 tcp:8791`; the app allows cleartext traffic. The desktop
and Android apps have not been verified, and iOS and Safari may refuse plain
HTTP from a secure page.

## Publishing a catalog

For distribution, use an array of `{ id, version, files }` entries in
`index.json`. `files` maps relative paths to lowercase SHA-256 hex
digests. Include the manifest, renderer and every asset the plugin uses.
Bundle the renderer into one ES module: the host imports the verified
bytes from a blob URL. Use `ctx.assetUrl()` for files under `assets/`
and `ctx.createWorker('dist/worker.js')` for a worker. Further workers go in
`dist/workers/`.
Catalog limits are 2 MiB and 256 entries. Individual plugins
allow up to 4,096 files totaling 128 MiB, with up to 256 KiB for the
manifest and 32 MiB for any other file. The same byte limits apply to
decoded downloads, including files read from the offline cache.

The host fetches the catalog and manifests first. It waits for approval
before downloading a network plugin's settings schema, styles, workers,
assets or renderer. Settings shows why a plugin cannot run on this client
before asking for trust. The review of a plugin also offers the plugins it
requires, each with its own box. The host checks eligibility again before saving
approvals. For each plugin the review shows the plugin ID, source, version,
permissions and a fingerprint of the plugin URL and sorted file hashes. Text by
the publisher stays in a labelled place of its own. An old enabled
switch alone never approves network code. Changing any listed file, including
the manifest, requires fresh approval even if the version stays the same.
Returning to the identical approved files on the same origin restores the
previous decision unless you disabled or removed the plugin.

### Which version runs

`revisions.ts` decides this in one table, from the listed revision, the approved
one and what the user chose. Only an approved revision with verified files on
this device ever runs.

| What the catalog lists                       | What runs until the user decides                                       |
| -------------------------------------------- | ---------------------------------------------------------------------- |
| The approved revision                        | That revision.                                                         |
| Another revision                             | Nothing. The plugin and its dependents are paused.                     |
| Another revision, after **Keep version**     | The approved one, whatever the catalog lists later.                    |
| Another revision that this client cannot run | The approved one. Settings says why the new one cannot run.            |
| The approved revision's file under `revoked` | Nothing. That revision is never offered again, also not as a rollback. |
| The plugin no longer                         | Nothing. Settings lists it, so that the user can remove it.            |
| Nothing, because `index.json` is gone        | The same for every plugin. Choices to keep a version stay.             |

A revocation or withdrawal also counts offline from the moment that this device
sees it, even if the new catalog could not be saved. Each account remembers what
it has seen of the plugins that it approved.

Only an index without the plugin, or HTTP 404 or 410 for `index.json`, withdraws
it. A web page instead of the index, for example during a deployment, is a fault:
the saved catalog still counts, and an update check fails.

A paused plugin can be disabled or removed without approving or downloading the
new version. Its cards stay in documents as inert blocks. `whileUpdateWaits` in
`revisions.ts` holds the pause as a policy: `'run'` would keep the approved
revision running until the user decides.

**Review all updates** approves several plugins with `Host.applyChanges`: every
file is verified first, the approvals are saved together or not at all, and the
page reloads once. The review names dependents that a new version would stop.
Turning a provider on again offers the dependents that were turned off with it.
A box is ticked at first only if the user asked for that plugin, or if one that
they asked for needs it. An update of a plugin that stays off needs nothing else.

A notice names each new version once. Windows that stay open read `index.json`
again when the user returns, at most once an hour, and never load plugin files
for it. **Check for updates** does the same at once.

On desktop, web, mobile web and Android, open **Settings → Plugins → Add
plugin**. Paste an HTTPS catalog directory or its `index.json` URL and choose
**Save and reload**. A bare origin selects `/plugins/`.
For example, `https://example.org/web/plugins/` lets all four clients use
the same marketplace feed. Entries appear under **Available from server**.
Choose **Install** for each plugin. Only installed plugins count toward
the total. Disabling an installation keeps it listed and stops execution.

Expand a plugin to **Remove** it. This disables its dependents, clears its
device preferences and hides it until you choose **Add plugin → Reinstall**.
Reinstalling requires fresh approval. Document metadata survives removal.
**Disconnect and reload** stops using the catalog but preserves
individual preferences for reconnecting to the same files.

Desktop, Android and iOS approve plugins and select a catalog once per device
profile, for every account that uses it. Plugin data is separate: user settings,
`storage.device` and `storage.local` belong to the account signed in to the
current workspace's server, and local workspaces have a scope of their own.
Plugins therefore start with the first opened workspace. Opening a workspace of
another account switches settings and device storage and reports the values that
differ. The page reloads when the account of the open workspace changes.
**Remove** deletes the data of every account.

`storage.local` follows a local workspace that becomes a cloud workspace, for
removed and disabled plugins too. If the copy fails, a message says so and the
local workspace stays. Deleting a workspace deletes its collections. Before the
page is hidden or reloaded, a window or tab closes or the app quits, the host
saves what open writers have not committed yet, for up to three seconds. It
keeps a batch that cannot be saved, names the plugin in a message and offers to
try again or save the batch as a file. While that or work that a plugin holds
with `ui.unsavedWork` is pending, the app asks before it closes or reloads and
before the plugin is disabled or removed.

Earlier versions kept the native data of all accounts together. It stays hidden
in server workspaces until the user says in a dialog whose it is; Settings
offers the same choice later. Every value is copied and read back before its
original is deleted, and never replaces one that the account already has,
including a newer one that a rollback set aside. Such a value stays where it
was, reserved for this account: Settings keeps offering it, but not to others.
If a collection has a newer format by then, its older records wait until the
plugin opens it and its `migrate` function converts them. A rollback restores
their originals. If the plugin deletes the key first, the waiting record is
deleted too. Only device data from before the separation is offered, not what
local workspaces wrote afterwards.

Web and mobile web check `/api/auth/session` before reading the account's
catalog URL. A failed first lookup is repeated once with a longer limit. If
that fails too, plugins stay unloaded until a successful reload. The host asks
again after fetching the catalog, once for all imports, and once before
activation. Only a confirmed change of account stops these later steps and
reloads the page; a server that does not answer does not. Approving, updating
and removing plugins, and each AI request, need a successful check. A session
or approval problem never counts toward the failed starts that disable a plugin.
Deployments can replace the catalog without rebuilding the app. A new catalog
takes effect on reload. Desktop and Android save the catalog in the device profile.
The server must allow cross-origin GET requests without credentials.
The host fetches each listed file with `?sha256=<file digest>` and
verifies the returned bytes. Configure CDNs to include this query in
the cache key and to bypass caching for `index.json`.
The host caches verified assets in IndexedDB for offline use.
When the catalog is unreachable, answers with HTTP 408, 429 or 5xx, stalls,
or returns something other than a catalog, the host uses the last valid one.
Settings reports this unless the device is offline. Cached files are rechecked
against their digests before loading. The host saves a new catalog only after
the manifests it lists. If one of them cannot be downloaded or saved, the saved
catalog keeps that plugin's previous entry, so it stays available offline until
any window has the manifest. If several windows start together, the catalog that
the server sent last is saved, whichever window finishes first.
Web and mobile web still require a successful session check. A catalog returning
HTTP 404 or 410 stays withdrawn on the next offline startup.

The catalog and each manifest must arrive within 3.5 seconds, because startup
waits for them. During installation, other files may take longer: the server
must start answering within 3.5 seconds and send data at least every 5 seconds.
Each file has 60 seconds plus one second per 16 KiB. Finished files are kept, so
a retry only repeats the others. Startup still limits each plugin to 10 seconds.
A file that misses this limit is fetched after startup. Neither the delay nor a
file that cannot be downloaded counts toward the three failed starts that
disable a plugin, even if a damaged copy of that file is saved.

After a successful start the host deletes saved files that no account on the
device needs. It keeps the current catalog's files and every approved, pinned
and rollback revision. **Remove** deletes the plugin's files unless another
account uses them. If another window is installing a plugin at that moment, a
later start deletes them, unless an installation of the removed plugin has begun
since. The manifest is kept while the catalog lists the plugin, so the plugin can
still be shown offline. `source.offlineReady` is false when the device could not
save every file the app uses. Other listed files, such as `THIRD-PARTY.txt`, are
neither downloaded nor counted.
Hashes check file integrity against the catalog; they do not establish
the identity of the publisher.

### Releases for different clients

A descriptor is one release, and `releases` may list up to five others, each
with `version`, `sdkVersion`, `engines`, `platforms`, `files`, `signature` and
an optional `path`. A client runs the newest of all these that fits its AFFiNE
version, platform and SDK and that is not revoked, and the descriptor itself if
none does, so that the usual reason shows. Give the descriptor `sdkVersion`,
`engines` and `platforms` too. `path` is the folder, relative to the catalog,
where a static server keeps the files of a release; a server that picks files
by `?sha256` needs none. The approval of a release does not depend on where its
files are. `hashieh-plugin catalog --keep` writes all of this. Older clients
read the descriptor alone.

### Publisher signatures

A release may carry `signature`: an Ed25519 signature by the manifest's
`publisherKey` over its ID, version and sorted file hashes (`signature.ts`).
A signature that does not match makes the release unreadable. The account
remembers the key of the first signed release it approves. A later release that
is signed with another key, or not at all, cannot be approved: the approved one
keeps running, and Settings says why and offers **Trust the new publisher**.
Trusting approves nothing by itself, and removing a plugin forgets its key.
A signature shows that the same key holder published both releases, never who
that is. Web views without Ed25519 load signed plugins, say that they cannot
check them, and remember no key.

Build only the targets you need from the repository root:

```sh
PUBLIC_PATH=/ yarn affine @affine/web build
PUBLIC_PATH=/ yarn affine @affine/mobile build
PUBLIC_PATH=/ yarn affine @affine/android build
yarn workspace @affine/android cap copy android
```

See the [fork build instructions](../../../tools/extensions/README.md)
for desktop packaging. The build removes stale plugin staging directories.
Desktop builds with plugin support require Rust 2024 edition support and,
on Linux, X11 development headers and libraries for the Shift key check.

Use `?plugins=off` on the web or `--disable-plugins` on desktop to start
without loading plugins. Desktop also checks Shift at startup where the
window system supports it. On Android, hold the app icon and choose **Start
without plugins**. Reopen normally to leave safe mode in a deployment. No
manager is mounted and no package is loaded during recovery. The retry notice
is specific to the failing revision. Replacing it starts the new revision.

In a development build, settings list the installed plugins from the
saved catalog. If that lacks an approved plugin, for example because storage was
full, safe mode asks the server. If the server does not answer either, the
plugin is listed by its ID. Plugins can be disabled, removed or rolled back, and
the catalog can be disconnected. No plugin code is imported. **Restart with
plugins** ends safe mode.

## Recovery

| What happens                                                                | What the host does                                                                                    |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| A plugin throws or times out in `configure` or `activate`                   | It fails for this session. After three failures that revision stays off until an explicit retry. |
| It fails because of a download, a permission, a quota or a cancellation     | It fails for this session without counting a failed start.                                            |
| A dependency failed or is off                                               | Dependents are `blocked`, name it and count nothing. Once it works, they start or say why not.        |
| The app hangs, crashes or reloads itself during a start or 10 seconds later | If this happens twice with one plugin at fault, that one stays off. Others start as usual.            |
| The app is closed again and again before its plugins are through            | It opens once without plugins, accuses none, and asks. One button brings all back.                    |
| The user disables, removes or updates a plugin in another window            | It stops here too, dependents first, and a notice offers to reload.                                   |
| The catalog lists a revision whose manifest cannot be downloaded            | The approved revision keeps running from its saved files, and settings reports the problem.           |

`page-witness.ts` writes down which plugins are starting, from a worker, because
that one goes on while the page is frozen. Each page load has a file of its own
in the origin's private file system, and the file stays locked as long as the
page is there. These files are on the disk at once. Local storage is not:
Chromium keeps it in memory for some seconds, and forgets that if it is ended.
A phase of a start is noted before it runs and until 10 seconds after it, because
a plugin can leave timers behind.

The next start of the app reads the files of the pages that are gone, and
`boot-guard.ts` judges how each of them ended:

| How the page ended                                                      | What it means                                                                       |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Closed, left, put in the background, or all its plugins were through    | Nothing.                                                                            |
| Without a word while it was running well: the browser or system stopped | It counts as one failed start and accuses nobody. The next start is as fast as any. |
| It froze, crashed, or code loaded it again                              | It counts as two, and the plugins that were starting are suspects.                  |

- At the next start, suspects activate one at a time, 10 seconds apart. The app
  and the other plugins do not wait for them, and a command still starts its
  plugin at once. A suspect that gets through is cleared.
- A suspect that breaks a second start, and evidently alone, stays off until the
  user turns it on or updates it. A plugin whose code was running at that moment
  needs no turn of its own. A freeze that lasted less than 10 seconds can have
  other causes, so then it takes a third start.
- After eight failed starts in a row without a culprit, the app opens without
  plugins and asks once. One start that gets through ends the row.

No clock is needed to tell which start came first, because each start reads and
deletes what the ones before it left.

There are cases in which nothing can be noted: a full disk, and browsers without
this file system, such as some private windows. There, each start counts as
failed from its beginning until its plugins are through or the user leaves. A
plugin that freezes the app is not found by name then, but the app still opens
without plugins after eight starts, as far as local storage takes the count. If
it cannot, start without plugins (`?plugins=off`, see above).

Browsers without the Navigation API do not announce a reload that code asks for.
There, a page that loads itself again looks like a user who does it, so it also
ends with the start without plugins.

Closing a desktop window raises no event in its pages. The main process
therefore calls `__flushPluginWriters` in pages that are starting plugins or
hold unsaved data, which also notes that the page was closed. Crashes of pages
are noted by the main process itself (`desktop-crashes.ts`).

The host logs each error that plugin code throws once, with the plugin ID,
version and phase. The plugin's row in settings keeps the last 50 of this
session with their stacks and causes, and **Copy errors** copies them.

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
manifest fields. The host checks the exact SDK version, platform,
AFFiNE engine range and plugin dependency versions before
loading code. Keep module evaluation free of side effects: execution of
`activate(ctx)` can wait for a command or a declared activation event.

| Task                                              | API                                                                        |
| ------------------------------------------------- | -------------------------------------------------------------------------- |
| Register a command or change its contextual label | `ctx.commands.register`, `ctx.commands.present`                            |
| Read and restore editor selections                | `ctx.selection.getAll`, `ctx.selection.set`                                |
| Read an unopened note or navigate to a block      | `ctx.docs.readBlocks`, `ctx.docs.open`                                     |
| Observe workspace and document changes            | `ctx.workspaces.onDidOpen`, `ctx.docs.onDidChange`                         |
| Edit text or structure                            | `doc.replaceText`, `doc.formatText`, `doc.insertBlock`, `doc.moveBlock`    |
| Store JSON on a block                             | `doc.records(blockId)` inside `doc.transact` for writes                    |
| Provide UI                                        | `ctx.ui.slots.register`, `ctx.ui.openPanel`, `ctx.ui.registerBlockMarkers` |
| Search or contribute text for indexing            | `ctx.search.query`, `ctx.search.registerContentProvider`                   |
| Find links and backlinks                          | `ctx.docs.references`                                                      |
| Access another plugin's activation result         | `ctx.plugins.exports` for a declared dependency                            |
| Release resources                                 | `ctx.onDispose`, `ctx.signal`                                              |

Declare `workspace.write` for document and workspace mutations, `storage`
for device, workspace and blob storage, and `net` for `ctx.net`. Name the
servers in `hosts`. `optionalCapabilities` start switched off until the user
allows them through `ctx.permissions.request`.
Settings use a JSON schema referenced by `contributes.settings.$ref`.
Available slot names are `app.sidebar`, `doc.sidebar`, `settings` and
`viewer.pdf.overlay`. A slot mount receives an element and props. Slot and
panel mounts must synchronously return an object with a `dispose()` method.
Views are pages at `/plugin/<plugin>/<view>` or tabs beside a note. Both
render `<PluginView>`, which mounts the view or says why it cannot. The
registry in `src/view-registry.ts` knows nothing about routes: core passes
`navigate` and `showTab` to it. Commands in AFFiNE's own menus come from
`src/doc-menus.ts` through `usePluginMenu`.

To add a slot, render `<PluginSlot>`, then extend `slotNames` in
`src/manifest.ts` and the SDK's `SlotProps`, CLI list and JSON Schema.
`test/sdk-contract.mjs` fails until they agree. It also runs the SDK's manifest
table through the host, the CLI and the JSON Schema.

Command, slot, view and AI tool IDs start with the plugin ID or its last
segment and a dot. Command IDs and inline attributes are shared by all plugins.
If two enabled plugins claim the same one, `resolvePlugins` keeps the first in
catalog order, disables the other with a reason naming both, and does not count
a failed start. If the first cannot load, the other takes its place for that
session. Unknown fields and slot names reject the whole manifest, so
publish rebuilt plugins before a client that adds a rule.

Use `tier: "internals"` only for features such as adding a BlockSuite
schema or overriding a framework service. `configure` and `activate` get the
stable API as well as `modules`, `editor`, `framework` and `services`. Declare
the supported app range in `engines.affine` and use the shared modules provided
to `configure`. See `test/fixtures/matrix.mjs` for a working example.

## Data and trust boundaries

- `WorkspaceBinding` tracks the active workspace, write permissions, editor
  and Yjs undo managers. `data.ts` exposes document handles. `read-blocks.ts`
  can read a closed note from local storage without opening an editor.
  Removing a document invalidates its handles and subscriptions even when
  its replacement has the same ID.
- Use `DocHandle.transact` for writes. Mutations check the live permission
  and workspace identity. `transactions.ts` decides whether writes are an Undo
  step. If the callback throws, it takes them out of the Yjs document again
  before any listener, Undo history or device sees them, and has the models of
  the editor read their values again. It works on Yjs internals, so run
  `transactions.test.mjs` before you update Yjs. Host code that changes a
  document for a plugin must go through `binding.transact`.
- `observe.ts` turns Yjs transactions into plugin events. Report a change that
  no block shows, such as lost access, with `binding.invalidate`. Attach
  document and editor observers with `binding.whileObserving`, so that they cost
  nothing while no plugin is on.
- Workspace ZIP imports, exports and document duplication preserve the
  `pluginData` of ordinary blocks even in builds without plugins and in safe mode.
  An archive containing this data includes a recovery note for older
  readers. These readers import the documents without their plugin data.
  Keep the original ZIP and import it again with a compatible reader;
  upgrading alone cannot recover the missing data. Current readers skip
  the note.
  Custom blocks travel the same way. Without their plugin, the BlockSuite store
  gives any namespaced flavour a hidden placeholder model (`UnknownBlockModel`)
  that keeps its props, stored version and position. Editing, copying, duplicating
  and archives therefore carry the block along until the plugin is back.
- `search.ts` connects content providers in each window to the indexer in the
  worker. The version stored with each indexed note includes the declared
  providers, their versions and flavours. A new or removed provider therefore
  reads all notes again, while a restart or a second window reads none. The
  text of an enabled plugin stays until that plugin has started. A window
  reports even when it has no providers, because another account on the device
  may have left text in the same index.
- A window answers with what it has after 60 ms. For the next 10 seconds, late
  text schedules another pass for that note. A plugin has four calls at a time
  and 10 seconds for each. A window that misses the 2.5-second deadline is asked
  again once it responds, and its old matches stay until then. When a
  window reports new providers, the others have to answer too. After 30 seconds
  without an answer, a window counts as crashed until it reports again. Notes
  that still lack text are read again at the next start.
- `search.ts` lists the block types that both of AFFiNE's crawlers pass on, the
  JavaScript one and `affine_doc_loader` in the native apps. Update
  `crawledFlavours` when a crawler changes. For other types that a provider
  names, the indexer reads the note again and adds the blocks that are missing.
- `search-query.ts` turns index results into plain text and ranges. Do not pass
  the index's own highlights to plugins: they are note text with tags inserted
  and nothing escaped. Links come from the index's `ref` rows.
  A server leaves notes out of a page after it has cut the page, so advance by
  the number of results asked for and stop only when `hasMore` is false.
- `shared.ts` supplies the exact instances used by AFFiNE. Bundling another
  copy of Yjs, Lit, Signals or the DI runtime can break identity checks.
  `module-versions.ts` lists the version of each module for `env.modules`.
  Change it when a library is upgraded. The SDK's upgrade check rejects a new
  major version, because it breaks plugins that are already published.
- `core-services.ts` names the core services that internals plugins can find.
  `test/sdk-types.ts` compares their members with the SDK. When core renames
  one of them, that check fails; update the SDK types and `engines.affine`.
- Capabilities guard host APIs. Renderer plugins run with the page's
  privileges. Install only reviewed code.
- `grants.ts` keeps what the user allows after the installation, together with
  all that the version asked for. An update that asks for more starts over, and
  its review says so. Use `host.grants.has` or `check`
  for every capability, never `manifest.capabilities`, and
  `host.grants.signal` for work that must end when a permission is taken away.
  A saved `false` also switches off a required capability.

### Network

`net.ts` checks servers and follows redirects. Requests must act for the
plugin, never for the AFFiNE user:

- **Desktop:** `desktop-net.ts` sends them from the main process in a session of
  their own. The default session adds the user's token to requests.
- **Android:** `PluginHttp.kt` sends them, without cookies or app headers.
- **Web and iOS:** the page's `fetch`, with `credentials: "omit"` unless a web
  plugin asks for a service's own cookies. The iOS app adds the user's token to
  any other value.

The page checks every redirect before the app follows it. A browser follows
redirects by itself, so the last address is checked afterwards.

### Desktop access

The app tab takes the safe-mode bridge once before importing any plugin.
There is no installation IPC, local plugin protocol or Node runner.
The host rejects manifests with a Node entry or capability before importing code.

## Checks

Run `yarn workspace @affine-ext/host test` from the repository root.
After `yarn typecheck`, run `yarn workspace @affine-ext/host typecheck`.
The separate type check uses the declarations generated for core because
the renderer adapter also consumes core services.

Use development builds for the fixture commands below. The [deployment checks](../../../tools/extensions/README.md#local-checks) exercise the production build separately.

With the corresponding builds and Playwright browsers installed,
run these from the repository root. Tests use temporary profiles and
local fixtures. The desktop check needs the native module, Electron main
process build, renderer build and a display.
For builds with `AFFINE_ENABLE_PLUGINS=false`, pass `--disabled` to either
`e2e.mjs` command.

```sh
node packages/frontend/plugin-host/test/transfer.mjs
node packages/frontend/plugin-host/test/mounts.mjs ../extensions
node packages/frontend/plugin-host/test/mounts.mjs ../extensions --webkit
node packages/frontend/plugin-host/test/files-browser.mjs
node packages/frontend/plugin-host/test/files-browser.mjs --webkit
node packages/frontend/plugin-host/test/recovery-browser.mjs
node packages/frontend/plugin-host/test/recovery-browser.mjs --webkit
node packages/frontend/plugin-host/test/writer-browser.mjs
node packages/frontend/plugin-host/test/writer-browser.mjs --webkit
node packages/frontend/plugin-host/test/move-browser.mjs
node packages/frontend/plugin-host/test/e2e.mjs
node packages/frontend/plugin-host/test/e2e.mjs --desktop
node packages/frontend/plugin-host/test/mobile.mjs
node packages/frontend/plugin-host/test/mobile.mjs --webkit
node packages/frontend/plugin-host/test/views.mjs
node packages/frontend/plugin-host/test/views.mjs --mobile
node packages/frontend/plugin-host/test/credentials-browser.mjs
node packages/frontend/plugin-host/test/credentials-browser.mjs --webkit
node packages/frontend/plugin-host/test/net-browser.mjs
node packages/frontend/plugin-host/test/net-browser.mjs --webkit
node packages/frontend/plugin-host/test/net-bodies-browser.mjs
node packages/frontend/plugin-host/test/net-bodies-browser.mjs --webkit
xvfb-run -a node packages/frontend/plugin-host/test/desktop-net.mjs
xvfb-run -a node packages/frontend/plugin-host/test/recovery-desktop.mjs
```
