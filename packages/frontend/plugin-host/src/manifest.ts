import { satisfies, valid, validRange } from 'semver';
import { z } from 'zod';

import { compileAIToolSchema } from './ai-schema';
import {
  compatibility,
  type FeatureOverrides,
  requiredFeatures,
  supportsPlatform,
} from './feature-compatibility';
import { supportedSdkVersions } from './sdk-version';

export const identifier = z
  .string()
  .max(160)
  .regex(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/)
  .refine(id => id !== 'index.json' && id !== 'revision.json');
const name = z.string().min(1).max(200);
// The host puts it into its own sentences. Line breaks, other control
// characters and changes of the writing direction could imitate those.
const pluginName = name.regex(
  /^[^\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]*$/u
);
const token = z.string().regex(/^[\w.-]+$/);
export const icon = z
  .string()
  .min(1)
  .max(2048)
  .regex(/^[Mm][MmLlHhVvCcSsQqTtAaZz\d.,\s+-]*$/);
const range = z
  .string()
  .min(1)
  .refine(value => !!validRange(value));
export const path = z
  .string()
  .regex(/^(?:[a-zA-Z0-9_-][\w.-]*\/)*[a-zA-Z0-9_-][\w.-]*$/);
const file = z
  .string()
  .transform(value => value.replace(/^\.\//, ''))
  .pipe(path);
const unique = (values: readonly unknown[]) =>
  new Set(values).size === values.length;

// Every place where core or the host renders a <PluginSlot>. The SDK
// documents the props of each one in SlotProps; test/sdk-manifest.mjs compares
// all three.
export const slotNames = [
  'app.sidebar',
  'doc.sidebar',
  'settings',
  'viewer.pdf.overlay',
] as const;
export const capability = z.enum([
  'storage',
  'workspace.write',
  'net',
  'ai.generate',
  'ai.tools',
  'access.read',
  'docs.delete',
  'links.read',
  'links.publish',
  'links.copy',
  'grants.read',
  'grants.manage',
  'invites.read',
  'invites.manage',
  'invites.copy',
  'membership.read',
  'membership.invite',
  'membership.manage',
  'history.read',
  'history.restore',
  'canvas.export',
  'pdf.read',
  'clipboard.copy',
  'notes.export',
  'notes.import',
  'workbench.read',
  'workbench.navigate',
  'workbench.manage',
  'settings.open',
  'workspaces.open',
  'workspaces.create',
  'sync.read',
  'sync.retry',
  'workspaces.profile',
  'storage.limits',
  'workspaces.export',
  'workspaces.import',
  'calendar.read',
  'shortcuts.system',
  'integrations.read',
  'integrations.sync',
  'native.actions',
  'files.shared',
  'files.directory',
  'ai.conversations',
  'ai.interface',
  'records.read',
  'records.export',
  'records.write',
  'records.manage',
  'records.authorize',
  'records.files.read',
  'records.files.write',
  'storage.export',
  'storage.import',
  'records.history',
  'records.share',
  'records.delete',
  'records.drafts',
  'records.offline',
  'records.sync',
  'records.approve',
  'records.jobs',
  'records.connections',
  'records.notify',
  'records.submissions',
  'editor.fields',
  'editor.observe',
  'editor.suggest',
  'embeds.external',
  'search.provide',
  'appearance.read',
  'appearance.manage',
  'templates.read',
  'templates.manage',
  'favorites.write',
  'notes.scoped',
  'workspaces.cross',
  'notes.read',
  'mentions.notify',
  'inbox.read',
  'inbox.write',
  'members.read',
  'comments.read',
  'comments.write',
]);

// Keep these rules equal to packages/cli/manifest.mjs in the SDK. Unknown
// fields are errors at every level, so a misspelled one cannot be ignored.
// Some fields are accepted before the feature that reads them ships; the
// SDK's doctor names those.
const command = z
  .object({
    id: token,
    title: name,
    keybinding: name.optional(),
    keybindingScope: z.enum(['editor', 'app']).optional(),
    icon: icon.optional(),
    menus: z
      .array(z.enum(['doc.header', 'doc.menu', 'docs.context', 'app.export']))
      .min(1)
      .refine(unique)
      .optional(),
    docs: z
      .object({
        write: z.boolean().optional(),
        multiple: z.boolean().optional(),
      })
      .strict()
      .optional(),
    editor: z
      .object({
        surfaces: z
          .array(z.enum(['slash', 'toolbar', 'more', 'mobile']))
          .min(1),
        title: name.optional(),
        aliases: z.array(name).optional(),
        flavours: z.array(name).min(1).optional(),
        selection: z.enum(['text', 'caret', 'block']).optional(),
        write: z.boolean().optional(),
        multiple: z.boolean().optional(),
        group: name.optional(),
        order: z.number().finite().optional(),
        description: z.string().min(1).max(400).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
const slot = z
  .object({ id: token, title: name, slot: z.enum(slotNames) })
  .strict();
const view = z
  .object({
    id: token,
    title: name,
    icon: icon.optional(),
    location: z.enum(['main', 'sidebar']).optional(),
    keepMounted: z.boolean().optional(),
  })
  .strict();
function isToolInput(value: unknown) {
  try {
    const { schema } = compileAIToolSchema(value);
    return 'type' in schema && schema.type === 'object';
  } catch {
    return false;
  }
}
const aiTool = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/),
    description: z.string().trim().min(1).max(400),
    kind: z.enum(['read', 'propose-edit', 'propose-action']),
    scope: z.enum(['document', 'workspace']).optional(),
    editor: z.enum(['page', 'edgeless']).optional(),
    network: z.boolean().optional(),
    inputSchema: z.record(z.unknown()).refine(isToolInput).optional(),
  })
  .strict()
  .refine(
    ({ scope, kind, editor }) =>
      scope !== 'workspace' || (kind === 'read' && !editor),
    {
      path: ['scope'],
      message: 'A tool with the scope "workspace" can only read, in any editor',
    }
  );
const link = z
  .string()
  .max(2048)
  .regex(/^https:\/\//)
  .url();
const changelog = z.union([
  z.string().max(2000),
  z
    .array(
      z
        .object({
          version: z.string().refine(value => !!valid(value)),
          date: z
            .string()
            .regex(/^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/)
            .optional(),
          notes: z.string().min(1).max(2000),
          breaking: z.boolean().optional(),
        })
        .strict()
    )
    .min(1)
    .max(100)
    .refine(items => unique(items.map(item => item.version)))
    .refine(
      items => items.reduce((sum, { notes }) => sum + notes.length, 0) <= 20_000
    ),
]);
// A host name, *.name for its subdomains, or * for servers the user enters.
const host = z
  .string()
  .max(260)
  .regex(
    /^(?:\*|(?:\*\.(?=[^.]+\.))?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::[1-9]\d{0,4})?)$/
  )
  .refine(value => !(Number(value.split(':')[1]) > 65535));

export const manifest = z
  .object({
    $schema: z.string().optional(),
    id: identifier,
    name: pluginName,
    description: z.string().max(400).optional(),
    changelog: changelog.optional(),
    icon: icon.optional(),
    author: z.object({ name, url: link.optional() }).strict().optional(),
    homepage: link.optional(),
    repository: link.optional(),
    license: z.string().min(1).max(100).optional(),
    // A raw 32-byte Ed25519 public key in base64.
    publisherKey: z
      .string()
      .regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/)
      .optional(),
    version: z.string().refine(value => !!valid(value)),
    sdkVersion: z.string().refine(value => valid(value) === value),
    requiredFeatures: requiredFeatures.optional(),
    /** The format of the settings. Without it, 1. */
    settingsVersion: z.number().int().positive().optional(),
    engines: z.object({ affine: range }).strict().optional(),
    tier: z.enum(['stable', 'internals', 'isolated']),
    main: z.enum(['dist/renderer.js', 'dist/program.json']),
    activation: z
      .array(
        z
          .string()
          .regex(
            /^on(Startup|Workspace|Doc|(?:Command|Block|Slot|View|AITool):[\w.:-]+)$/
          )
      )
      .default([]),
    dependencies: z.record(identifier, range).default({}),
    optionalDependencies: z.record(identifier, range).optional(),
    capabilities: z.array(capability).default([]),
    optionalCapabilities: z.array(capability).refine(unique).optional(),
    hosts: z.array(host).max(64).refine(unique).optional(),
    platforms: z
      .array(z.enum(['desktop', 'web', 'mobile', 'ios', 'android']))
      .min(1),
    locales: z
      .record(
        z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/),
        file.refine(value => value.endsWith('.json'))
      )
      .optional(),
    lazyAssets: z
      .array(file.refine(value => value.startsWith('assets/')))
      .refine(unique)
      .optional(),
    contributes: z
      .object({
        commands: z.array(command).default([]),
        slots: z.array(slot).default([]),
        views: z.array(view).default([]),
        aiTools: z.array(aiTool).max(16).default([]),
        settings: z.object({ $ref: file }).strict().optional(),
        blockFlavours: z
          .array(z.string().regex(/^[\w.-]+:[\w-]+$/))
          .default([]),
        inlineAttributes: z.array(token).default([]),
      })
      .strict()
      .default({}),
  })
  .strict()
  .superRefine((definition, ctx) => {
    const reject = (message: string, ...path: (string | number)[]) =>
      ctx.addIssue({ code: 'custom', message, path });
    const { capabilities, optionalCapabilities = [], contributes } = definition;
    if (
      (definition.tier === 'isolated') !==
      (definition.main === 'dist/program.json')
    ) {
      reject(
        'Isolated packages use dist/program.json and never a renderer',
        'main'
      );
    }
    if (definition.tier === 'isolated') {
      if (definition.sdkVersion !== '1.1.0')
        reject('Isolated programs require SDK 1.1.0', 'sdkVersion');
      if (!definition.requiredFeatures?.includes('isolated-execution'))
        reject('Declare isolated-execution', 'requiredFeatures');
      if (
        capabilities.length > 1 ||
        capabilities.some(value => value !== 'storage')
      )
        reject(
          'An isolated program can request only private storage',
          'capabilities'
        );
      if (
        definition.activation.length ||
        definition.hosts ||
        definition.icon ||
        definition.locales ||
        definition.lazyAssets ||
        definition.settingsVersion !== undefined ||
        Object.keys(definition.dependencies).length ||
        definition.optionalDependencies ||
        definition.optionalCapabilities
      )
        reject('An isolated program only runs its declared commands', 'tier');
      const {
        commands,
        slots,
        views,
        aiTools,
        settings,
        blockFlavours,
        inlineAttributes,
      } = contributes;
      if (
        !commands.length ||
        commands.length > 16 ||
        slots.length ||
        views.length ||
        aiTools.length ||
        settings ||
        blockFlavours.length ||
        inlineAttributes.length ||
        commands.some(
          command =>
            command.id.length > 200 ||
            !pluginName.safeParse(command.title).success ||
            Object.keys(command).some(name => name !== 'id' && name !== 'title')
        )
      )
        reject(
          'Declare one to sixteen commands with id and title only',
          'contributes'
        );
    }
    if (optionalCapabilities.includes('workspaces.cross'))
      reject(
        'Choose cross-workspace access explicitly',
        'optionalCapabilities'
      );
    if (capabilities.includes('workspaces.cross')) {
      if (!capabilities.includes('notes.scoped'))
        reject('Cross-workspace access requires scoped notes', 'capabilities');
      if (!definition.requiredFeatures?.includes('cross-workspace-notes'))
        reject('Declare cross-workspace-notes', 'requiredFeatures');
    }
    if (optionalCapabilities.includes('notes.scoped'))
      reject(
        'A scoped package must always require notes.scoped',
        'optionalCapabilities'
      );
    if (capabilities.includes('notes.scoped')) {
      const allowed = new Set<string>([
        'notes.scoped',
        'notes.read',
        'workspace.write',
        'storage',
        'notes.export',
        'links.read',
        'links.publish',
        'members.read',
        'grants.read',
        'grants.manage',
      ]);
      if (capabilities.includes('workspaces.cross')) {
        allowed.add('workspaces.cross');
        allowed.add('notes.import');
      }
      if (definition.tier !== 'stable')
        reject('Only stable packages may use scoped notes', 'tier');
      if (definition.sdkVersion !== '1.1.0')
        reject('Scoped notes require SDK 1.1.0', 'sdkVersion');
      if (!definition.requiredFeatures?.includes('scoped-notes'))
        reject('Declare scoped-notes', 'requiredFeatures');
      if (
        !capabilities.includes('notes.read') ||
        capabilities.some(key => !allowed.has(key))
      )
        reject(
          'Scoped notes require notes.read and only support note actions',
          'capabilities'
        );
      if (definition.optionalCapabilities)
        reject(
          'All scoped data permissions must be explicit',
          'optionalCapabilities'
        );
      if (
        Object.keys(definition.dependencies).length ||
        definition.optionalDependencies
      )
        reject('Scoped packages cannot use dependencies', 'dependencies');
      if (
        definition.activation.some(
          name => name !== 'onWorkspace' && !name.startsWith('onCommand:')
        )
      )
        reject('Activate on a workspace or a declared command', 'activation');
      const {
        commands,
        slots,
        views,
        aiTools,
        settings,
        blockFlavours,
        inlineAttributes,
      } = contributes;
      if (
        definition.settingsVersion !== undefined ||
        !commands.length ||
        commands.length > 16 ||
        slots.length ||
        views.length ||
        aiTools.length ||
        settings ||
        blockFlavours.length ||
        inlineAttributes.length ||
        commands.some(
          command =>
            command.id.length > 200 ||
            !pluginName.safeParse(command.title).success ||
            Object.keys(command).some(name => name !== 'id' && name !== 'title')
        )
      )
        reject(
          'Declare one to sixteen commands with id and title only',
          'contributes'
        );
    }
    if (definition.sdkVersion === '1.0.0' && definition.requiredFeatures) {
      reject('Required features need SDK 1.1.0', 'sdkVersion');
    }
    if (
      definition.sdkVersion === '1.0.0' &&
      [...capabilities, ...optionalCapabilities].some(
        permission =>
          permission === 'access.read' ||
          permission === 'docs.delete' ||
          permission.startsWith('links.') ||
          permission.startsWith('grants.') ||
          permission.startsWith('invites.') ||
          permission.startsWith('membership.') ||
          permission === 'mentions.notify' ||
          permission === 'inbox.read' ||
          permission === 'inbox.write' ||
          permission === 'notes.read' ||
          permission === 'favorites.write' ||
          permission === 'templates.manage' ||
          permission === 'templates.read' ||
          permission === 'appearance.manage' ||
          permission === 'appearance.read' ||
          permission === 'search.provide' ||
          permission === 'embeds.external' ||
          permission === 'editor.suggest' ||
          permission === 'editor.observe' ||
          permission === 'canvas.export' ||
          permission === 'pdf.read' ||
          permission === 'clipboard.copy' ||
          permission === 'notes.export' ||
          permission === 'notes.import' ||
          permission === 'workbench.read' ||
          permission === 'workbench.navigate' ||
          permission === 'workbench.manage' ||
          permission === 'settings.open' ||
          permission === 'workspaces.open' ||
          permission === 'workspaces.create' ||
          permission === 'sync.read' ||
          permission === 'sync.retry' ||
          permission === 'workspaces.profile' ||
          permission === 'storage.limits' ||
          permission === 'workspaces.export' ||
          permission === 'workspaces.import' ||
          permission === 'calendar.read' ||
          permission === 'shortcuts.system' ||
          permission === 'integrations.read' ||
          permission === 'integrations.sync' ||
          permission === 'native.actions' ||
          permission === 'files.shared' ||
          permission === 'files.directory' ||
          permission === 'ai.conversations' ||
          permission === 'ai.interface' ||
          permission === 'records.read' ||
          permission === 'records.export' ||
          permission === 'records.write' ||
          permission === 'records.manage' ||
          permission === 'records.authorize' ||
          permission === 'records.files.read' ||
          permission === 'records.files.write' ||
          permission === 'storage.export' ||
          permission === 'storage.import' ||
          permission === 'records.history' ||
          permission === 'records.share' ||
          permission === 'records.delete' ||
          permission === 'records.drafts' ||
          permission === 'records.offline' ||
          permission === 'records.sync' ||
          permission === 'records.approve' ||
          permission === 'records.jobs' ||
          permission === 'records.connections' ||
          permission === 'records.notify' ||
          permission === 'records.submissions' ||
          permission === 'editor.fields' ||
          permission.startsWith('history.')
      )
    ) {
      reject('These permissions require SDK 1.1.0', 'sdkVersion');
    }
    if (definition.tier === 'internals' && !definition.engines) {
      reject('Internals require engines.affine', 'engines');
    }
    for (const id of Object.keys(definition.optionalDependencies ?? {})) {
      if (id === definition.id || Object.hasOwn(definition.dependencies, id)) {
        reject(`Invalid optional dependency ${id}`, 'optionalDependencies', id);
      }
    }
    optionalCapabilities.forEach((value, index) => {
      if (capabilities.includes(value)) {
        reject(`${value} is already required`, 'optionalCapabilities', index);
      }
    });
    if (
      definition.hosts &&
      ![...capabilities, ...optionalCapabilities].includes('net')
    ) {
      reject('hosts requires the net capability', 'hosts');
    }
    const requested = new Set([...capabilities, ...optionalCapabilities]);
    contributes.aiTools.forEach(({ id, kind, network }, index) => {
      const path = ['contributes', 'aiTools', index] as const;
      const need = (
        name: z.infer<typeof capability>,
        ...field: ['kind' | 'network'] | []
      ) => {
        if (!requested.has(name)) {
          reject(`Tool ${id} requires ${name}`, ...path, ...field);
        }
      };
      need('ai.tools');
      if (kind === 'propose-edit') {
        need('workspace.write', 'kind');
      }
      if (network) {
        need('net', 'network');
      }
    });
    contributes.commands.forEach((command, index) => {
      const path = ['contributes', 'commands', index, 'editor'] as const;
      for (const key of ['editor', 'docs'] as const) {
        if (command[key]?.write && !capabilities.includes('workspace.write')) {
          reject(
            `Command ${command.id} requires workspace.write`,
            'contributes',
            'commands',
            index,
            key,
            'write'
          );
        }
      }
      if (command.docs && !command.menus) {
        reject(
          `Command ${command.id} needs menus for its docs rules`,
          'contributes',
          'commands',
          index,
          'docs'
        );
      }
      const surfaces: string[] = command.editor?.surfaces ?? [];
      if (
        !unique(surfaces) ||
        (surfaces.includes('more') && surfaces.includes('toolbar'))
      ) {
        reject(
          `Duplicate editor placement for ${command.id}: list each surface once, and "toolbar" or "more", not both`,
          ...path,
          'surfaces'
        );
      }
    });
    const prefix = definition.id.slice(definition.id.lastIndexOf('.') + 1);
    const owned = (value: string) =>
      [definition.id, prefix].some(
        start =>
          value.startsWith(start + '.') && value.length > start.length + 1
      );
    for (const key of ['commands', 'slots', 'views', 'aiTools'] as const) {
      const seen = new Set<string>();
      contributes[key].forEach(({ id }, index) => {
        const path = ['contributes', key, index, 'id'] as const;
        if (!owned(id)) {
          reject(
            `${id} must start with "${prefix}." or "${definition.id}."`,
            ...path
          );
        }
        if (seen.has(id)) {
          reject(`Duplicate ID ${id}`, ...path);
        }
        seen.add(id);
      });
    }
    const { blockFlavours, inlineAttributes } = contributes;
    if (!unique(blockFlavours) || !unique(inlineAttributes)) {
      reject('Duplicate editor contribution', 'contributes');
    }
    blockFlavours.forEach((flavour, index) => {
      if (!flavour.startsWith(definition.id + ':')) {
        reject(
          `Invalid block flavour ${flavour}`,
          'contributes',
          'blockFlavours',
          index
        );
      }
    });
    inlineAttributes.forEach((field, index) => {
      if (
        !field.startsWith(definition.id + '.') &&
        !(
          field.startsWith(prefix) &&
          /^[A-Z]\w*$/.test(field.slice(prefix.length))
        )
      ) {
        reject(
          `Invalid inline attribute ${field}`,
          'contributes',
          'inlineAttributes',
          index
        );
      }
    });
  });

export type Manifest = z.infer<typeof manifest>;

/** The `sdkVersion` of a manifest that was written before there was an SDK 1.0. */
export const beforeSdk = 'before 1.0';

export type Platform = Manifest['platforms'][number];

/**
 * All plugins share one namespace for command IDs and inline attributes, and
 * the last segment of a plugin ID can repeat. Slots, views and AI tools are
 * kept per plugin, and a block flavour contains the full plugin ID.
 */
export function findConflict(
  definition: Manifest,
  others: Iterable<Manifest>
): string | undefined {
  const { commands, inlineAttributes } = definition.contributes;
  for (const other of others) {
    if (other.id === definition.id) {
      continue;
    }
    const taken = new Set(other.contributes.commands.map(({ id }) => id));
    const command = commands.find(({ id }) => taken.has(id));
    const attribute = inlineAttributes.find(key =>
      other.contributes.inlineAttributes.includes(key)
    );
    const claim =
      (command && `command ${command.id}`) ??
      (attribute && `inline attribute ${attribute}`);
    if (claim) {
      return `Disable ${other.name} (${other.id}) first: both plugins define the ${claim}`;
    }
  }
  return undefined;
}

/**
 * Why a client can never run this version, whatever else is installed. Without
 * `version`, the required version of AFFiNE is not checked.
 */
export function hostIssue(
  {
    sdkVersion,
    engines,
    platforms,
    requiredFeatures: names,
  }: Pick<
    Manifest,
    'sdkVersion' | 'engines' | 'platforms' | 'requiredFeatures'
  >,
  platform: Platform,
  version?: string,
  overrides?: FeatureOverrides
): string | undefined {
  if (!supportedSdkVersions.some(supported => supported === sdkVersion)) {
    return `Requires SDK ${sdkVersion}; host provides ${supportedSdkVersions.join(', ')}`;
  }
  if (engines && version && !satisfies(version, engines.affine)) {
    return `Requires AFFiNE ${engines.affine}`;
  }
  if (!supportsPlatform(platforms, platform)) {
    return `Unsupported platform: ${platform}`;
  }
  if (names?.length) {
    const { missing } = compatibility(names, platform, overrides);
    if (missing.length)
      return `Missing required features: ${missing.join(', ')}`;
  }
  return undefined;
}

export function resolvePlugins(
  plugins: Map<string, Manifest>,
  platform: Platform,
  version: string,
  /** Plugins that keep what they claim. Defaults to those accepted so far. */
  enabled?: Manifest[],
  overrides?: FeatureOverrides
) {
  const failures = new Map<string, string>();
  const order: string[] = [];
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (id: string): boolean => {
    if (done.has(id)) {
      return true;
    }
    const fail = (reason: string) => {
      failures.set(id, reason);
      return false;
    };
    if (failures.has(id)) {
      return false;
    }
    if (visiting.has(id)) {
      return fail(`Dependency cycle: ${[...visiting, id].join(' → ')}`);
    }
    const definition = plugins.get(id);
    if (!definition) {
      return false;
    }
    const issue = hostIssue(definition, platform, version, overrides);
    if (issue) {
      return fail(issue);
    }
    visiting.add(id);
    try {
      for (const [dep, range] of Object.entries(definition.dependencies)) {
        const target = plugins.get(dep);
        const other =
          target &&
          !satisfies(target.version, range) &&
          `found ${target.version}`;
        if (!target || other || !visit(dep)) {
          return fail(
            failures.get(id) ??
              `Requires ${dep}@${range}: ${other || (failures.get(dep) ?? 'unavailable')}`
          );
        }
      }
      const conflict = findConflict(
        definition,
        enabled ?? order.flatMap(key => plugins.get(key) ?? [])
      );
      if (conflict) {
        return fail(conflict);
      }
      done.add(id);
      order.push(id);
      return true;
    } finally {
      visiting.delete(id);
    }
  };
  plugins.forEach((_, id) => visit(id));
  return { order, failures };
}
