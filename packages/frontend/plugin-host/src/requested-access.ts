import type { Manifest } from './manifest';

export const serverAccess = (host: string) =>
  host === '*' ? 'Servers that you allow' : `Server ${host}`;
export const toolAccess = ({
  id,
  kind,
  network,
}: Manifest['contributes']['aiTools'][number]) =>
  `AI action ${id} (${kind}${network ? ', network' : ''})`;

/** What a plugin may do, in a form to compare with another version. */
export function requestedAccess(manifest: Manifest): string[] {
  return [
    ...manifest.capabilities,
    ...(manifest.optionalCapabilities ?? []).map(key => `${key} (optional)`),
    ...(manifest.hosts ?? []).map(serverAccess),
    ...manifest.contributes.aiTools.map(toolAccess),
  ];
}
