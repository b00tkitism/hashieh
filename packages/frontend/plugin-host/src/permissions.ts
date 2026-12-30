import { I18n } from '@affine/i18n';

import { plainText } from './ai-schema';
import { asksForServers, type Permission, toolNetwork } from './grants';
import type { Manifest } from './manifest';
import { requestedAccess, serverAccess, toolAccess } from './requested-access';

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
  'access.read': () => [
    I18n['com.affine.plugins.permission.name.access-read'](),
    I18n['com.affine.plugins.permission.access-read'](),
  ],
  'docs.delete': () => [
    I18n['com.affine.plugins.permission.name.docs-delete'](),
    I18n['com.affine.plugins.permission.docs-delete'](),
  ],
  'links.read': () => [
    I18n['com.affine.plugins.permission.name.links-read'](),
    I18n['com.affine.plugins.permission.links-read'](),
  ],
  'links.publish': () => [
    I18n['com.affine.plugins.permission.name.links-publish'](),
    I18n['com.affine.plugins.permission.links-publish'](),
  ],
  'links.copy': () => [
    I18n['com.affine.plugins.permission.name.links-copy'](),
    I18n['com.affine.plugins.permission.links-copy'](),
  ],
  'grants.read': () => [
    I18n['com.affine.plugins.permission.name.grants-read'](),
    I18n['com.affine.plugins.permission.grants-read'](),
  ],
  'grants.manage': () => [
    I18n['com.affine.plugins.permission.name.grants-manage'](),
    I18n['com.affine.plugins.permission.grants-manage'](),
  ],
  'invites.read': () => [
    I18n['com.affine.plugins.permission.name.invites-read'](),
    I18n['com.affine.plugins.permission.invites-read'](),
  ],
  'invites.manage': () => [
    I18n['com.affine.plugins.permission.name.invites-manage'](),
    I18n['com.affine.plugins.permission.invites-manage'](),
  ],
  'invites.copy': () => [
    I18n['com.affine.plugins.permission.name.invites-copy'](),
    I18n['com.affine.plugins.permission.invites-copy'](),
  ],
  'history.read': () => [
    I18n['com.affine.plugins.permission.name.history-read'](),
    I18n['com.affine.plugins.permission.history-read'](),
  ],
  'history.restore': () => [
    I18n['com.affine.plugins.permission.name.history-restore'](),
    I18n['com.affine.plugins.permission.history-restore'](),
  ],
  'membership.read': () => [
    I18n['com.affine.plugins.permission.name.membership-read'](),
    I18n['com.affine.plugins.permission.membership-read'](),
  ],
  'membership.invite': () => [
    I18n['com.affine.plugins.permission.name.membership-invite'](),
    I18n['com.affine.plugins.permission.membership-invite'](),
  ],
  'membership.manage': () => [
    I18n['com.affine.plugins.permission.name.membership-manage'](),
    I18n['com.affine.plugins.permission.membership-manage'](),
  ],
  'mentions.notify': () => [
    I18n['com.affine.plugins.permission.name.mentions-notify'](),
    I18n['com.affine.plugins.permission.mentions-notify'](),
  ],
  'inbox.read': () => [
    I18n['com.affine.plugins.permission.name.inbox-read'](),
    I18n['com.affine.plugins.permission.inbox-read'](),
  ],
  'inbox.write': () => [
    I18n['com.affine.plugins.permission.name.inbox-write'](),
    I18n['com.affine.plugins.permission.inbox-write'](),
  ],
  'workspaces.cross': () => [
    I18n['com.affine.plugins.permission.name.workspaces-cross'](),
    I18n['com.affine.plugins.permission.workspaces-cross'](),
  ],
  'notes.scoped': () => [
    I18n['com.affine.plugins.permission.name.notes-scoped'](),
    I18n['com.affine.plugins.permission.notes-scoped'](),
  ],
  'notes.read': () => [
    I18n['com.affine.plugins.permission.name.notes-read'](),
    I18n['com.affine.plugins.permission.notes-read'](),
  ],
  'favorites.write': () => [
    I18n['com.affine.plugins.permission.name.favorites-write'](),
    I18n['com.affine.plugins.permission.favorites-write'](),
  ],
  'templates.manage': () => [
    I18n['com.affine.plugins.permission.name.templates-manage'](),
    I18n['com.affine.plugins.permission.templates-manage'](),
  ],
  'templates.read': () => [
    I18n['com.affine.plugins.permission.name.templates-read'](),
    I18n['com.affine.plugins.permission.templates-read'](),
  ],
  'appearance.manage': () => [
    I18n['com.affine.plugins.permission.name.appearance-manage'](),
    I18n['com.affine.plugins.permission.appearance-manage'](),
  ],
  'appearance.read': () => [
    I18n['com.affine.plugins.permission.name.appearance-read'](),
    I18n['com.affine.plugins.permission.appearance-read'](),
  ],
  'search.provide': () => [
    I18n['com.affine.plugins.permission.name.search-provide'](),
    I18n['com.affine.plugins.permission.search-provide'](),
  ],
  'embeds.external': () => [
    I18n['com.affine.plugins.permission.name.embeds-external'](),
    I18n['com.affine.plugins.permission.embeds-external'](),
  ],
  'editor.suggest': () => [
    I18n['com.affine.plugins.permission.name.editor-suggest'](),
    I18n['com.affine.plugins.permission.editor-suggest'](),
  ],
  'editor.observe': () => [
    I18n['com.affine.plugins.permission.name.editor-observe'](),
    I18n['com.affine.plugins.permission.editor-observe'](),
  ],
  'canvas.export': () => [
    I18n['com.affine.plugins.permission.name.canvas-export'](),
    I18n['com.affine.plugins.permission.canvas-export'](),
  ],
  'pdf.read': () => [
    I18n['com.affine.plugins.permission.name.pdf-read'](),
    I18n['com.affine.plugins.permission.pdf-read'](),
  ],
  'clipboard.copy': () => [
    I18n['com.affine.plugins.permission.name.clipboard-copy'](),
    I18n['com.affine.plugins.permission.clipboard-copy'](),
  ],
  'notes.export': () => [
    I18n['com.affine.plugins.permission.name.notes-export'](),
    I18n['com.affine.plugins.permission.notes-export'](),
  ],
  'notes.import': () => [
    I18n['com.affine.plugins.permission.name.notes-import'](),
    I18n['com.affine.plugins.permission.notes-import'](),
  ],
  'workbench.read': () => [
    I18n['com.affine.plugins.permission.name.workbench-read'](),
    I18n['com.affine.plugins.permission.workbench-read'](),
  ],
  'workbench.navigate': () => [
    I18n['com.affine.plugins.permission.name.workbench-navigate'](),
    I18n['com.affine.plugins.permission.workbench-navigate'](),
  ],
  'workbench.manage': () => [
    I18n['com.affine.plugins.permission.name.workbench-manage'](),
    I18n['com.affine.plugins.permission.workbench-manage'](),
  ],
  'settings.open': () => [
    I18n['com.affine.plugins.permission.name.settings-open'](),
    I18n['com.affine.plugins.permission.settings-open'](),
  ],
  'workspaces.open': () => [
    I18n['com.affine.plugins.permission.name.workspaces-open'](),
    I18n['com.affine.plugins.permission.workspaces-open'](),
  ],
  'workspaces.create': () => [
    I18n['com.affine.plugins.permission.name.workspaces-create'](),
    I18n['com.affine.plugins.permission.workspaces-create'](),
  ],
  'sync.read': () => [
    I18n['com.affine.plugins.permission.name.sync-read'](),
    I18n['com.affine.plugins.permission.sync-read'](),
  ],
  'sync.retry': () => [
    I18n['com.affine.plugins.permission.name.sync-retry'](),
    I18n['com.affine.plugins.permission.sync-retry'](),
  ],
  'workspaces.profile': () => [
    I18n['com.affine.plugins.permission.name.workspaces-profile'](),
    I18n['com.affine.plugins.permission.workspaces-profile'](),
  ],
  'storage.limits': () => [
    I18n['com.affine.plugins.permission.name.storage-limits'](),
    I18n['com.affine.plugins.permission.storage-limits'](),
  ],
  'workspaces.export': () => [
    I18n['com.affine.plugins.permission.name.workspaces-export'](),
    I18n['com.affine.plugins.permission.workspaces-export'](),
  ],
  'workspaces.import': () => [
    I18n['com.affine.plugins.permission.name.workspaces-import'](),
    I18n['com.affine.plugins.permission.workspaces-import'](),
  ],
  'calendar.read': () => [
    I18n['com.affine.plugins.permission.name.calendar-read'](),
    I18n['com.affine.plugins.permission.calendar-read'](),
  ],
  'shortcuts.system': () => [
    I18n['com.affine.plugins.permission.name.shortcuts-system'](),
    I18n['com.affine.plugins.permission.shortcuts-system'](),
  ],
  'integrations.read': () => [
    I18n['com.affine.plugins.permission.name.integrations-read'](),
    I18n['com.affine.plugins.permission.integrations-read'](),
  ],
  'integrations.sync': () => [
    I18n['com.affine.plugins.permission.name.integrations-sync'](),
    I18n['com.affine.plugins.permission.integrations-sync'](),
  ],
  'native.actions': () => [
    I18n['com.affine.plugins.permission.name.native-actions'](),
    I18n['com.affine.plugins.permission.native-actions'](),
  ],
  'files.shared': () => [
    I18n['com.affine.plugins.permission.name.files-shared'](),
    I18n['com.affine.plugins.permission.files-shared'](),
  ],
  'files.directory': () => [
    I18n['com.affine.plugins.permission.name.files-directory'](),
    I18n['com.affine.plugins.permission.files-directory'](),
  ],
  'ai.conversations': () => [
    I18n['com.affine.plugins.permission.name.ai-conversations'](),
    I18n['com.affine.plugins.permission.ai-conversations'](),
  ],
  'ai.interface': () => [
    I18n['com.affine.plugins.permission.name.ai-interface'](),
    I18n['com.affine.plugins.permission.ai-interface'](),
  ],
  'records.read': () => [
    I18n['com.affine.plugins.permission.name.records-read'](),
    I18n['com.affine.plugins.permission.records-read'](),
  ],
  'records.export': () => [
    I18n['com.affine.plugins.permission.name.records-export'](),
    I18n['com.affine.plugins.permission.records-export'](),
  ],
  'records.write': () => [
    I18n['com.affine.plugins.permission.name.records-write'](),
    I18n['com.affine.plugins.permission.records-write'](),
  ],
  'records.manage': () => [
    I18n['com.affine.plugins.permission.name.records-manage'](),
    I18n['com.affine.plugins.permission.records-manage'](),
  ],
  'records.authorize': () => [
    I18n['com.affine.plugins.permission.name.records-authorize'](),
    I18n['com.affine.plugins.permission.records-authorize'](),
  ],
  'records.files.read': () => [
    I18n['com.affine.plugins.permission.name.records-files-read'](),
    I18n['com.affine.plugins.permission.records-files-read'](),
  ],
  'records.files.write': () => [
    I18n['com.affine.plugins.permission.name.records-files-write'](),
    I18n['com.affine.plugins.permission.records-files-write'](),
  ],
  'storage.export': () => [
    I18n['com.affine.plugins.permission.name.storage-export'](),
    I18n['com.affine.plugins.permission.storage-export'](),
  ],
  'storage.import': () => [
    I18n['com.affine.plugins.permission.name.storage-import'](),
    I18n['com.affine.plugins.permission.storage-import'](),
  ],
  'records.history': () => [
    I18n['com.affine.plugins.permission.name.records-history'](),
    I18n['com.affine.plugins.permission.records-history'](),
  ],
  'records.share': () => [
    I18n['com.affine.plugins.permission.name.records-share'](),
    I18n['com.affine.plugins.permission.records-share'](),
  ],
  'records.delete': () => [
    I18n['com.affine.plugins.permission.name.records-delete'](),
    I18n['com.affine.plugins.permission.records-delete'](),
  ],
  'records.offline': () => [
    I18n['com.affine.plugins.permission.name.records-offline'](),
    I18n['com.affine.plugins.permission.records-offline'](),
  ],
  'records.drafts': () => [
    I18n['com.affine.plugins.permission.name.records-drafts'](),
    I18n['com.affine.plugins.permission.records-drafts'](),
  ],
  'records.sync': () => [
    I18n['com.affine.plugins.permission.name.records-sync'](),
    I18n['com.affine.plugins.permission.records-sync'](),
  ],
  'records.approve': () => [
    I18n['com.affine.plugins.permission.name.records-approve'](),
    I18n['com.affine.plugins.permission.records-approve'](),
  ],
  'records.jobs': () => [
    I18n['com.affine.plugins.permission.name.records-jobs'](),
    I18n['com.affine.plugins.permission.records-jobs'](),
  ],
  'records.connections': () => [
    I18n['com.affine.plugins.permission.name.records-connections'](),
    I18n['com.affine.plugins.permission.records-connections'](),
  ],
  'records.notify': () => [
    I18n['com.affine.plugins.permission.name.records-notify'](),
    I18n['com.affine.plugins.permission.records-notify'](),
  ],
  'records.submissions': () => [
    I18n['com.affine.plugins.permission.name.records-submissions'](),
    I18n['com.affine.plugins.permission.records-submissions'](),
  ],
  'editor.fields': () => [
    I18n['com.affine.plugins.permission.name.editor-fields'](),
    I18n['com.affine.plugins.permission.editor-fields'](),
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
  if (
    manifest.tier === 'isolated' &&
    (permission === 'read' || permission === 'storage')
  ) {
    const storage = permission === 'storage';
    return {
      permission,
      name: storage
        ? I18n['com.affine.plugins.isolated.storage-title']()
        : I18n['com.affine.plugins.isolated.title'](),
      text: storage
        ? I18n['com.affine.plugins.isolated.storage']()
        : I18n['com.affine.plugins.isolated.description'](),
      shown: [],
      details: [],
    };
  }
  if (permission.startsWith('net:')) {
    const host = permission.slice('net:'.length);
    const name = I18n['com.affine.plugins.permission.name.server']({ host });
    const text = words.net()[1];
    return { permission, name, text, shown: [], details: [] };
  }
  if (
    permission === 'notes.read' &&
    manifest.capabilities.includes('notes.scoped')
  )
    return {
      permission,
      name: I18n['com.affine.plugins.permission.name.read-scoped'](),
      text: I18n['com.affine.plugins.permission.read-scoped'](),
      shown: [],
      details: [],
    };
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
    ...(manifest.capabilities.includes('notes.scoped')
      ? []
      : [describe(false)('read')]),
    ...manifest.capabilities.map(describe(false)),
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

/** What this version may do and the approved one could not. */
export function newPermissions(previous: Manifest | undefined, next: Manifest) {
  const expands =
    (previous?.tier === 'isolated' && next.tier !== 'isolated') ||
    (previous?.capabilities.includes('notes.scoped') &&
      !next.capabilities.includes('notes.scoped') &&
      next.tier !== 'isolated');
  const before = expands ? [] : previous && requestedAccess(previous);
  const added = requestedAccess(next).flatMap(access => {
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
  return expands ? [permissionText(next, 'read').name, ...added] : added;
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
    ...(manifest.requiredFeatures ?? []).map(name => `Feature ${name}`),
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
