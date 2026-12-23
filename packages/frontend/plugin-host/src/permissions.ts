import { asksForServers, type Permission } from './grants';
import type { Manifest } from './manifest';

// Reading needs no capability, so it belongs in every approval.
export const readAccess =
  'Every plugin can read the notes stored on this device, including notes that are not open.';

const descriptions: Record<Manifest['capabilities'][number], string> = {
  'workspace.write':
    'Change or delete the contents of your notes and other data that syncs with your workspaces.',
  storage:
    'Keep data on this device and in your workspaces, and read files attached to your notes.',
  net: 'Contact servers on the internet. This can send out anything the plugin can read.',
  'ai.generate':
    'Send explicitly supplied text to AFFiNE AI. May use your AI quota.',
  'ai.tools':
    'Expose plugin actions and their results to AFFiNE chat. Edits require separate confirmation.',
};

export function permissionDescription(
  capability: Manifest['capabilities'][number]
) {
  return `${capability}: ${descriptions[capability]}`;
}

/** Which servers `net` means, for people. */
function serverDescription(manifest: Manifest) {
  const servers = (manifest.hosts ?? []).filter(host => host !== '*');
  const asks = asksForServers(manifest);
  return [
    servers.length ? `Servers: ${servers.join(', ')}.` : '',
    asks ? 'It asks you before it contacts any other server.' : '',
  ]
    .filter(Boolean)
    .join(' ');
}

const describe = (
  manifest: Manifest,
  capability: Manifest['capabilities'][number]
) =>
  permissionDescription(capability) +
  (capability === 'net' ? ` ${serverDescription(manifest)}` : '');

/** Everything the user approves by installing, and what may be asked later. */
export function permissionDescriptions(manifest: Manifest) {
  return [
    ...manifest.capabilities.map(name => describe(manifest, name)),
    ...(manifest.optionalCapabilities ?? []).map(
      name => `Asks you first: ${describe(manifest, name)}`
    ),
  ];
}

/** The text of a question that a running plugin causes. */
export function permissionQuestion(manifest: Manifest, permission: Permission) {
  if (permission.startsWith('net:')) {
    return `net: ${descriptions.net}`;
  }
  return describe(manifest, permission as Manifest['capabilities'][number]);
}

/** What a plugin may do, in a form to compare with another version. */
export function requestedAccess(manifest: Manifest): string[] {
  return [
    ...manifest.capabilities,
    ...(manifest.optionalCapabilities ?? []).map(key => `${key} (optional)`),
    ...(manifest.hosts ?? []).map(host =>
      host === '*' ? 'Servers that you allow' : `Server ${host}`
    ),
  ];
}

function requirements(manifest: Manifest) {
  return new Set([
    ...requestedAccess(manifest),
    `SDK ${manifest.sdkVersion}`,
    ...Object.entries(manifest.dependencies).map(
      ([id, range]) => `${id}@${range}`
    ),
    ...Object.entries(manifest.optionalDependencies ?? {}).map(
      ([id, range]) => `${id}@${range} (optional)`
    ),
    manifest.tier,
  ]);
}

export function changes(previous: Manifest | undefined, next: Manifest) {
  if (!previous) {
    return [];
  }
  const before = requirements(previous);
  const after = requirements(next);
  return [
    ...[...after].filter(key => !before.has(key)).map(key => `+ ${key}`),
    ...[...before].filter(key => !after.has(key)).map(key => `− ${key}`),
  ];
}
