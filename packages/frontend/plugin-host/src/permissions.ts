import { I18n } from '@affine/i18n';

import { plainText } from './ai-schema';
import { asksForServers, type Permission, toolNetwork } from './grants';
import type { Manifest } from './manifest';

// Reading needs no capability, so it belongs in every approval.
export const readAccess = () => I18n['com.affine.plugins.permission.read']();

const descriptions: Record<Manifest['capabilities'][number], () => string> = {
  'workspace.write': () => I18n['com.affine.plugins.permission.write'](),
  storage: () => I18n['com.affine.plugins.permission.storage'](),
  net: () => I18n['com.affine.plugins.permission.net'](),
  'ai.generate': () => I18n['com.affine.plugins.permission.ai-generate'](),
  'ai.tools': () => I18n['com.affine.plugins.permission.ai-tools'](),
  'members.read': () => I18n['com.affine.plugins.permission.members-read'](),
  'comments.read': () => I18n['com.affine.plugins.permission.comments-read'](),
  'comments.write': () =>
    I18n['com.affine.plugins.permission.comments-write'](),
};

export function permissionDescription(
  capability: Manifest['capabilities'][number]
) {
  return `${capability}: ${descriptions[capability]()}`;
}

/** Which servers `net` means, for people. */
function serverDescription(manifest: Manifest) {
  const servers = (manifest.hosts ?? []).filter(host => host !== '*');
  const asks = asksForServers(manifest);
  return [
    servers.length
      ? I18n['com.affine.plugins.permission.servers']({
          servers: servers.join(', '),
        })
      : '',
    asks ? I18n['com.affine.plugins.permission.other-servers']() : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** What the plugin offers to chat, for people. The text is the author's. */
const toolDescriptions = ({ contributes }: Manifest) =>
  contributes.aiTools
    .map(({ id, description, network }) => {
      const text = `${id}: “${plainText(description, 400)}”`;
      return network
        ? I18n['com.affine.plugins.permission.tool-network']({ tool: text })
        : text;
    })
    .join(' ');

const describe = (
  manifest: Manifest,
  capability: Manifest['capabilities'][number]
) =>
  [
    permissionDescription(capability),
    capability === 'net' && serverDescription(manifest),
    capability === 'ai.tools' && toolDescriptions(manifest),
  ]
    .filter(Boolean)
    .join(' ');

/** Everything the user approves by installing, and what may be asked later. */
export function permissionDescriptions(manifest: Manifest) {
  return [
    ...manifest.capabilities.map(name => describe(manifest, name)),
    ...(manifest.optionalCapabilities ?? []).map(name =>
      I18n['com.affine.plugins.permission.asks']({
        permission: describe(manifest, name),
      })
    ),
  ];
}

/** The text of a question that a running plugin causes. */
export function permissionQuestion(manifest: Manifest, permission: Permission) {
  if (permission === toolNetwork) {
    return I18n['com.affine.plugins.permission.ai-tools-network']();
  }
  if (permission.startsWith('net:')) {
    return permissionDescription('net');
  }
  return describe(manifest, permission as Manifest['capabilities'][number]);
}

const serverAccess = (host: string) =>
  host === '*' ? 'Servers that you allow' : `Server ${host}`;
const toolAccess = ({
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

/** What this version may do and the approved one could not. */
export function newPermissions(previous: Manifest | undefined, next: Manifest) {
  const before = previous && requestedAccess(previous);
  return requestedAccess(next).flatMap(access => {
    if (!before || before.includes(access)) {
      return [];
    }
    const required = next.capabilities.find(name => name === access);
    const optional = next.optionalCapabilities?.find(
      name => `${name} (optional)` === access
    );
    return required
      ? [permissionDescription(required)]
      : optional
        ? [
            I18n['com.affine.plugins.permission.asks']({
              permission: permissionDescription(optional),
            }),
          ]
        : [accessDescription(next, access)];
  });
}

/** A new server or AI action, for people. */
function accessDescription(manifest: Manifest, access: string) {
  const host = manifest.hosts?.find(host => serverAccess(host) === access);
  if (host !== undefined) {
    return host === '*'
      ? I18n['com.affine.plugins.permission.other-servers']()
      : I18n['com.affine.plugins.permission.new-server']({ server: host });
  }
  const tool = manifest.contributes.aiTools.find(
    tool => toolAccess(tool) === access
  );
  if (!tool) {
    return access;
  }
  const { id, kind } = tool;
  return tool.network
    ? I18n['com.affine.plugins.permission.new-ai-action-network']({ id, kind })
    : I18n['com.affine.plugins.permission.new-ai-action']({ id, kind });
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
