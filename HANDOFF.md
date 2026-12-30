# Hashieh contributor guide

Hashieh is built on AFFiNE. The application contains the extension host. The SDK and plugin sources live in a separate repository.

## Working on the host

Read [the host guide](packages/frontend/plugin-host/README.md) for the plugin lifecycle, shared modules and tests. Register services and schemas synchronously in `configure()`. Wait for the host to boot before importing the application. Run `activate()` after the first render.

Use the host's shared modules for editor state, rendering and dependency injection. A second copy can split document state or prevent a service lookup from working.

## Checking a release

Follow [the build and upgrade instructions](tools/extensions/README.md). The extension workflow pins the compatible SDK commit. Check both repositories together when changing that contract.

Keep site configuration, deployment records, signing material and account details outside this checkout.
