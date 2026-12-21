import type { Manifest } from './manifest';

function requirements(manifest: Manifest) {
  return new Set([
    ...manifest.capabilities,
    `API ${manifest.apiVersion}`,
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
