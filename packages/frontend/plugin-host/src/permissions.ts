import { I18n } from '@affine/i18n';

import { plainText } from './ai-schema';
import { asksForServers, type Permission, toolNetwork } from './grants';
import type { Manifest } from './manifest';

type Capability = Manifest['capabilities'][number];

/** One permission in the words that every question and page uses. */
export type PermissionText = {
  permission: Permission | 'read';
  name: string;
  /** One sentence about what that allows. */
  text: string;
  /** Which servers and AI actions that means, for everybody to see. */
  shown: string[];
  /** What only some people want to know. */
  details: string[];
};

const words: Record<
  Capability | 'read' | typeof toolNetwork,
  () => [name: string, text: string]
> = {
  // Reading needs no capability, so it belongs in every approval.
  read: () => [
    I18n['com.affine.plugins.permission.name.read'](),
    I18n['com.affine.plugins.permission.read'](),
  ],
  'workspace.write': () => [
    I18n['com.affine.plugins.permission.name.write'](),
    I18n['com.affine.plugins.permission.write'](),
  ],
  storage: () => [
    I18n['com.affine.plugins.permission.name.storage'](),
    I18n['com.affine.plugins.permission.storage'](),
  ],
  net: () => [
    I18n['com.affine.plugins.permission.name.net'](),
    I18n['com.affine.plugins.permission.net'](),
  ],
  'ai.generate': () => [
    I18n['com.affine.plugins.permission.name.ai-generate'](),
    I18n['com.affine.plugins.permission.ai-generate'](),
  ],
  'ai.tools': () => [
    I18n['com.affine.plugins.permission.name.ai-tools'](),
    I18n['com.affine.plugins.permission.ai-tools'](),
  ],
  [toolNetwork]: () => [
    I18n['com.affine.plugins.permission.name.ai-tools-network'](),
    I18n['com.affine.plugins.permission.ai-tools-network'](),
  ],
  'members.read': () => [
    I18n['com.affine.plugins.permission.name.members-read'](),
    I18n['com.affine.plugins.permission.members-read'](),
  ],
  'comments.read': () => [
    I18n['com.affine.plugins.permission.name.comments-read'](),
    I18n['com.affine.plugins.permission.comments-read'](),
  ],
  'comments.write': () => [
    I18n['com.affine.plugins.permission.name.comments-write'](),
    I18n['com.affine.plugins.permission.comments-write'](),
  ],
};

/** Which servers `net` means. */
function serverDetails(manifest: Manifest) {
  const servers = (manifest.hosts ?? []).filter(host => host !== '*');
  return [
    ...(servers.length
      ? [
          I18n['com.affine.plugins.permission.servers']({
            servers: servers.join(', '),
          }),
        ]
      : []),
    ...(asksForServers(manifest)
      ? [I18n['com.affine.plugins.permission.other-servers']()]
      : []),
  ];
}

type Tool = Manifest['contributes']['aiTools'][number];

const withNetwork = ({ network }: Tool, tool: string) =>
  network ? I18n['com.affine.plugins.permission.tool-network']({ tool }) : tool;

/** What the plugin offers to chat. The text is the author's. */
const toolDetails = ({ contributes }: Manifest) =>
  contributes.aiTools.map(tool =>
    withNetwork(tool, `${tool.id}: “${plainText(tool.description, 400)}”`)
  );

function shown(manifest: Manifest, permission: PermissionText['permission']) {
  const { aiTools } = manifest.contributes;
  if (permission === 'net') {
    return serverDetails(manifest);
  }
  return permission === 'ai.tools' && aiTools.length
    ? [
        I18n['com.affine.plugins.permission.ai-actions']({
          actions: aiTools.map(tool => withNetwork(tool, tool.id)).join(', '),
        }),
      ]
    : [];
}

function details(manifest: Manifest, permission: PermissionText['permission']) {
  switch (permission) {
    case 'read':
      return [I18n['com.affine.plugins.permission.read-details']()];
    case 'ai.tools':
      return [
        I18n['com.affine.plugins.permission.ai-tools-details'](),
        ...toolDetails(manifest),
      ];
    default:
      return [];
  }
}

export function permissionText(
  manifest: Manifest,
  permission: PermissionText['permission']
): PermissionText {
  if (permission.startsWith('net:')) {
    const host = permission.slice('net:'.length);
    const name = I18n['com.affine.plugins.permission.name.server']({ host });
    const text = words.net()[1];
    return { permission, name, text, shown: [], details: [] };
  }
  const [name, text] = words[permission as keyof typeof words]();
  return {
    permission,
    name,
    text,
    shown: shown(manifest, permission),
    details: details(manifest, permission),
  };
}

/** Everything the user approves by installing, and what may be asked later. */
export function permissionTexts(
  manifest: Manifest
): (PermissionText & { asks: boolean })[] {
  const describe = (asks: boolean) => (permission: Capability | 'read') => ({
    ...permissionText(manifest, permission),
    asks,
  });
  return [
    ...(['read', ...manifest.capabilities] as const).map(describe(false)),
    ...(manifest.optionalCapabilities ?? []).map(describe(true)),
  ];
}

/** For authors and support, who know the names from the manifest. */
export const technicalName = (permission: PermissionText['permission']) =>
  permission === 'read'
    ? []
    : [I18n['com.affine.plugins.permission.technical']({ name: permission })];

/** The text of a question that a running plugin causes. */
export function permissionQuestion(manifest: Manifest, permission: Permission) {
  const { name, text, ...more } = permissionText(manifest, permission);
  const details = [...more.shown, ...more.details];
  // The title names the server already.
  return [
    ...(permission.startsWith('net:') ? [] : [name]),
    text,
    ...(details.length ? ['', ...details] : []),
  ].join('\n');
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
      ? [permissionText(next, required).name]
      : optional
        ? [
            I18n['com.affine.plugins.permission.asks']({
              permission: permissionText(next, optional).name,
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
