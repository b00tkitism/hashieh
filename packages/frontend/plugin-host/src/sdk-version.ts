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
  'modules',
  'files',
  'search-index',
  'tasks',
  'schedules',
  'worker-calls',
  'transactions',
  'change-events',
  'local-collections',
  'unsaved-work',
  'update-lifecycle',
  'views',
  'doc-menus',
  'published-pages',
  'canvas-structure',
  'doc-lifecycle',
  'doc-metadata',
  'doc-links',
  'workspace-info',
  'ai-tool-context',
]);
