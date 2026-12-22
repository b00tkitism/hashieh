import type { Manifest } from './manifest';

export function permissionDescription(
  capability: Manifest['capabilities'][number]
) {
  switch (capability) {
    case 'ai.generate':
      return 'ai.generate: Send explicitly supplied text to AFFiNE AI. May use your AI quota.';
    case 'ai.tools':
      return 'ai.tools: Expose plugin actions and their results to AFFiNE chat. Edits require separate confirmation.';
    default:
      return capability;
  }
}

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
