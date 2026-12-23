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

// Only what the host acts on. A server in the approval would read as a limit,
// so `hosts` and `optionalCapabilities` belong here once the host enforces them.
function requirements(manifest: Manifest) {
  return new Set([
    ...manifest.capabilities,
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
