// The contract this host was built with, and the newest one it lists.
export const sdkVersion = '1.0.0';

// Manifests name one exact version, never a range. A release that only adds
// to the contract appends its version here, so plugins built for an older one
// keep loading. Remove a version only when the host breaks its promises.
export const supportedSdkVersions = [sdkVersion] as const;

export type SdkVersion = (typeof supportedSdkVersions)[number];

// Names answered by ctx.env.supports(). Add one with each public addition
// that a plugin might want to detect, and document it beside its types.
export const features: ReadonlySet<string> = new Set([
  'errors',
  'secrets',
  'auth',
  'open-external',
  'permissions',
  'sockets',
  'access',
  'blob-refs',
  'canvas-structure',
  'canvas-elements',
  'canvas-events',
  'doc-canvas',
  'canvas-tools',
  'canvas-render',
  'canvas-present',
  'canvas-blocks',
  'modules',
  'files',
  'tasks',
  'schedules',
  'worker-calls',
  'search-index',
  'transactions',
  'change-events',
  'local-collections',
  'unsaved-work',
  'update-lifecycle',
  'views',
  'doc-menus',
  'editor-commands',
  'editor-input',
  'published-pages',
  'doc-lifecycle',
  'doc-metadata',
  'doc-links',
  'doc-reads',
  'doc-edits',
  'page-blocks',
  'databases',
  'convert',
  'markdown-view',
  'block-adapters',
  'database-types',
  'workspace-info',
  'ai-tool-context',
  'ai-chat-surfaces',
  'ai-review',
  'journals',
  'folders',
  'collections',
  'current-user',
  'members',
  'comments',
  'ai-chat',
  'semantic-search',
  'user-storage',
  'storage-transactions',
  'shared-text',
  'settings-formats',
]);
