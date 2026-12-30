import { recordType, validDefinitions } from '@affine/realtime/records';
import type {
  BlockModel,
  BlockSchema,
  BlockSchemaExtension,
  BlockSchemaIdentifier,
  BlockSchemaType,
  ExtensionType,
  internalPrimitives,
  Text,
} from '@blocksuite/affine/store';
import type {
  Framework,
  GeneralIdentifier,
  Identifier,
} from '@toeverything/infra';

import { blockAdapters } from './block-adapters';
import { cardToolbar } from './card-toolbar';
import { Contributions, framesOf, inlineFields } from './contributions';
import type { coreScopes, coreServices } from './core-services';
import {
  blockView,
  defineViews,
  fallbackStyle,
  inlineView,
} from './custom-views';
import { databaseAccess, type DatabaseOwner } from './database-access';
import type { DatabaseExtensions } from './database-views';
import type { DataContext } from './doc-handle';
import { type FileCandidate, fileViewer, linkEmbed } from './embeds';
import { errorText, PluginError } from './errors';
import { assertSynchronous, Signal } from './lifetime';
import type { Entry, Handler, Hook, Options } from './plugin';
import type { modules } from './shared';
import { addStyle } from './ui';
type Build = (scope: string) => unknown;

/** What a framework holds, by scope path, then name, then variant. */
const registrations = (framework: Framework) =>
  framework['components'] as Map<string, Map<string, Map<string, unknown>>>;

// The framework and editor build their registries at different times. Both
// commit a plugin's changes only after every hook from that plugin succeeds.
export class ExtensionRegistry {
  private configuring?: Entry;
  private readonly fileViewers = new Set<FileCandidate>();
  readonly created = new Signal<unknown>();
  readonly views = new Set<Hook<Build>>();
  readonly stores = new Set<Hook<Build>>();
  readonly schemas = new Map<string, BlockSchemaType>();
  readonly contributions = new WeakMap<Entry, Contributions>();
  private readonly claimed = new Set<string>();
  private readonly schemaExtensions = new WeakSet<ExtensionType>();
  readonly framework = new Set<Hook<(framework: unknown) => unknown>>();

  constructor(
    private readonly options: Options,
    private readonly fail: (entry: Entry, reason: unknown) => void,
    private readonly refresh: (failed?: boolean) => void,
    /** Runs a plugin's hooks, noticing if they never return. */
    private readonly watch: (
      entry: Entry,
      phase: string,
      run: () => void
    ) => void,
    /** What the cells and views of a plugin in databases can do. */
    private readonly access: (
      entry: Entry
    ) => Pick<DataContext, 'binding' | 'check' | 'mayWrite' | 'watchGrants'>
  ) {}

  configure(entry: Entry) {
    const internal = entry.manifest.tier === 'internals';
    this.configuring = entry;
    try {
      const api = {
        ...this.stable(entry),
        ...(internal ? this.internals(entry, true) : {}),
      };
      const result = entry.plugin?.configure?.(api);
      assertSynchronous(result, 'configure');
      if (
        !validDefinitions([
          ...(this.contributions.get(entry)?.recordTypes.values() ?? []),
        ])
      )
        throw new PluginError(
          'invalid',
          'Unresolved record definition or validation target'
        );
    } finally {
      this.configuring = undefined;
    }

    for (const flavour of entry.manifest.contributes.blockFlavours) {
      if (!this.schemas.has(flavour)) {
        throw new PluginError('invalid', `Missing schema for ${flavour}`);
      }
    }
    const registered = this.contributions.get(entry);
    const fields = new Set(
      [...(registered?.inlines.values() ?? [])].flatMap(inlineFields)
    );
    for (const key of entry.manifest.contributes.inlineAttributes) {
      // An internals plugin can add the attribute with its own view extension,
      // which only runs when an editor opens.
      if (!fields.has(key) && !internal) {
        throw new PluginError('invalid', `Missing inline attribute ${key}`);
      }
    }
  }

  stable(entry: Entry) {
    const { editor } = this.internals(entry, true);
    const { lifetime } = entry;
    const shared = this.options.modules as typeof modules;
    const declarations = new Contributions();
    this.contributions.set(entry, declarations);
    lifetime.add(() => this.contributions.delete(entry), 'host:extension');
    const scopes = [
      'page',
      'edgeless',
      'mobile-page',
      'mobile-edgeless',
      'preview-page',
      'preview-edgeless',
    ];
    const guard = () => {
      lifetime.assertActive();
      if (this.configuring !== entry) {
        throw new PluginError('invalid', 'Only allowed during configure');
      }
    };
    const names = new Set<string>();
    const declareName = (name: string) => {
      if (names.has(name)) {
        throw new PluginError('invalid', `Duplicate name: ${name}`);
      }
      names.add(name);
    };
    // Databases that are open by then show it as soon as it is there.
    const extend = (
      add: (to: DatabaseExtensions, owner: DatabaseOwner) => () => void
    ) => {
      this.options
        .databases?.()
        .then(databases => {
          if (lifetime.disposed) {
            return;
          }
          const owner = databaseAccess({
            id: entry.manifest.id,
            lifetime,
            contributions: declarations,
            ...this.access(entry),
          });
          lifetime.add(add(databases, owner), 'host:extension');
        })
        .catch(error => lifetime.report('database types', error));
    };
    return {
      registerRecordType: (input: unknown) => {
        guard();
        const parsed = recordType.safeParse(input);
        if (
          !parsed.success ||
          parsed.data.fields.some(field => field.custom) ||
          declarations.recordTypes.has(parsed.data.type) ||
          declarations.recordTypes.size >= 32
        )
          throw new PluginError(
            'invalid',
            'Expected a unique, valid record type'
          );
        declarations.recordTypes.set(parsed.data.type, parsed.data);
      },
      registerDatabaseColumn: (input: unknown) => {
        guard();
        const spec = declarations.database.addColumn(input, entry);
        extend((to, owner) => to.addColumn(owner, spec));
      },
      registerDatabaseView: (input: unknown) => {
        guard();
        const spec = declarations.database.addView(input, entry);
        defineViews(shared);
        extend((to, owner) => to.addView(owner, spec));
      },
      registerBlock: (input: unknown) => {
        guard();
        const spec = declarations.addBlock(input, entry);
        const { defineBlockSchema, FallbackTextModel, FrameBlockModel } =
          shared['@blocksuite/affine/store'];
        editor.registerSchema(
          defineBlockSchema({
            flavour: spec.flavour,
            metadata: {
              version: spec.version,
              role: 'content',
              children: [],
              // readProperties supplies defaults. Opening a block that
              // predates a field must not write to the document.
              lazyDefaults: true,
              // insertCustomBlock puts it into a paragraph with its text.
              mirror: 'affine:paragraph',
              frames: framesOf(spec),
            },
            props: internal => ({
              ...(spec.storage?.defaults ?? spec.defaults),
              text: internal.Text(''),
            }),
            // The view decides what it shows of the text.
            toModel: () =>
              (spec.editableText
                ? new FrameBlockModel()
                : new FallbackTextModel()) as BlockModel<never>,
          })
        );
        const definition = { spec, lifetime };
        editor.registerStore(() => blockAdapters(spec, declarations, lifetime));
        editor.registerView(scopes, () => blockView(shared, definition));
        editor.registerView(['page', 'edgeless'], () =>
          cardToolbar(shared, spec.flavour)
        );
        if (declarations.blocks.size === 1 && typeof document !== 'undefined') {
          addStyle(lifetime, fallbackStyle);
        }
      },
      registerInline: (input: unknown) => {
        guard();
        const spec = declarations.addInline(input, entry, this.claimed);
        editor.registerView(scopes, () =>
          inlineView(shared, { spec, lifetime })
        );
      },
      registerEmbed: (input: unknown) => {
        guard();
        const extension = linkEmbed(input, entry);
        declareName(extension.name);
        editor.registerStore(() => extension);
      },
      registerFileViewer: (input: unknown) => {
        guard();
        const extension = fileViewer(shared, input, entry, this.fileViewers, {
          ...this.access(entry),
          declareName,
        });
        editor.registerView(scopes, () => extension);
      },
    };
  }

  applyFramework(framework: Framework) {
    // Framework.clone copies registration maps, preserving service identities.
    // Commit a second clone so a late callback cannot change the live graph.
    for (const owner of new Set([...this.framework].map(hook => hook.owner))) {
      if (owner.lifetime.disposed) {
        continue;
      }
      try {
        this.watch(owner, 'framework', () => {
          const draft = framework.clone();
          const start = performance.now();
          for (const hook of this.framework) {
            if (hook.owner !== owner) {
              continue;
            }
            const result = hook.fn(draft);

            assertSynchronous(result, 'Framework configuration');
            if (performance.now() - start >= (this.options.timeout ?? 10000)) {
              throw new PluginError(
                'timeout',
                'Framework configuration timed out'
              );
            }
          }
          this.checkScopes(framework, draft);
          Object.assign(framework, draft.clone());
        });
      } catch (error) {
        this.fail(owner, error);
      }
    }
  }

  // The app opens each scope in one place, and has each of its services in one
  // scope. The framework accepts them anywhere, but the app would not use them.
  private checkScopes(app: Framework, draft: Framework) {
    const services = Object.entries(this.options.services ?? {});
    const scopes = Object.entries(this.options.scopes ?? {});
    if (!services.length && !scopes.length) {
      return;
    }
    const used = registrations(app);
    const added = registrations(draft);
    // Only the framework can tell the name that it gives a class.
    const nameOf = (key: unknown) => {
      const probe = new (draft.constructor as typeof Framework)();
      probe.addFactory(key as GeneralIdentifier<unknown>, () => null);
      return [...registrations(probe).values()][0]?.keys().next()
        .value as string;
    };
    for (const [label, service] of services) {
      const name = nameOf(service);
      for (const [place, names] of added) {
        if (names.get(name)?.size && !used.get(place)?.get(name)?.size) {
          throw new PluginError(
            'invalid',
            `${label} belongs to a workspace. Register it in framework.scopes.WorkspaceScope`
          );
        }
      }
    }
    const labels = new Map(scopes.map(([label, key]) => [nameOf(key), label]));
    for (const [name, label] of labels) {
      const home = [...used.keys()].find(
        place => place.split('/').at(-1) === name
      );
      for (const place of added.keys()) {
        const path = place.split('/');
        const index = path.indexOf(name);
        if (
          home !== undefined &&
          index !== -1 &&
          !used.has(path.slice(0, index + 1).join('/'))
        ) {
          const chain = home
            .split('/')
            .map(part => `.scope(${labels.get(part) ?? part})`);
          throw new PluginError(
            'invalid',
            `The app never opens ${label} there. Use draft${chain.join('')}`
          );
        }
      }
    }
  }

  applyExtensions(
    di: Parameters<ExtensionType['setup']>[0],
    kind: 'views' | 'stores',
    scope: string
  ) {
    const registry = this[kind];
    if (!registry.size) {
      return;
    }
    const { BlockSchemaIdentifier: schema } = this.options.modules[
      '@blocksuite/affine/store'
    ] as { BlockSchemaIdentifier: typeof BlockSchemaIdentifier };
    // A plugin can register several hooks. Publish all of its changes together,
    // only after the last setup succeeded. Keep the live container out of any
    // callbacks that retained a draft.
    const hooks = Array.from(registry);
    for (const owner of new Set(hooks.map(h => h.owner))) {
      if (owner.lifetime.disposed) {
        continue;
      }
      try {
        this.watch(owner, `${kind}:${scope}`, () => {
          const draft = di.clone();
          for (const hook of hooks) {
            if (hook.owner !== owner || !registry.has(hook)) {
              continue;
            }
            const extensions = [hook.fn(scope)].flat(
              Infinity
            ) as ExtensionType[];
            for (const ext of extensions) {
              if (!registry.has(hook)) {
                break;
              }
              if (!ext || typeof ext.setup !== 'function') {
                assertSynchronous(ext, 'BlockSuite extension');
                throw new PluginError(
                  'invalid',
                  'Expected a synchronous BlockSuite extension'
                );
              }
              const before = draft.getFactoryAll(schema);
              const result: unknown = ext.setup(draft);

              assertSynchronous(result, 'BlockSuite setup');
              if (!this.schemaExtensions.has(ext)) {
                const after = draft.getFactoryAll(schema);
                if (
                  before.size !== after.size ||
                  [...before].some(
                    ([key, factory]) => after.get(key) !== factory
                  )
                ) {
                  throw new PluginError(
                    'invalid',
                    'Use editor.registerSchema during configure'
                  );
                }
              }
            }
          }
          if (!owner.lifetime.disposed) {
            Object.assign(di, draft.clone());
          }
        });
      } catch (error) {
        this.fail(owner, error);
      }
    }
  }

  private register<T>(entry: Entry, set: Set<Hook<T>>, fn: T, editor = false) {
    const hook = { owner: entry, fn };
    set.add(hook);
    if (editor) {
      this.refresh();
    }
    return entry.lifetime.add(() => {
      set.delete(hook);
      if (editor) {
        // Its own failure, or that of a plugin that it needs.
        this.refresh(entry.status === 'failed' || entry.status === 'blocked');
      }
    }, 'extension');
  }

  internals(entry: Entry, configuring = false) {
    const { lifetime } = entry;
    const configureOnly = () => {
      lifetime.assertActive();
      if (!configuring || this.configuring !== entry) {
        throw new PluginError('invalid', 'Only allowed during configure');
      }
    };
    return {
      modules: this.options.modules,
      services: this.options.services as typeof coreServices,
      framework: {
        scopes: this.options.scopes as typeof coreScopes,
        configure: (fn: (framework: unknown) => void) => {
          configureOnly();
          return this.register(entry, this.framework, fn);
        },
        get: (identifier: GeneralIdentifier<unknown>) => {
          lifetime.assertActive();
          // The framework accepts the same: an identifier or a named class.
          const named =
            typeof identifier === 'function' ? identifier.name : undefined;
          if (!(identifier as Identifier<unknown>)?.identifierName && !named) {
            throw new PluginError('invalid', 'Unknown service identifier');
          }
          let service: unknown;
          try {
            service = this.options.service?.(identifier);
          } catch (cause) {
            // Its constructor failed, or something that it needs is missing.
            throw cause instanceof PluginError
              ? cause
              : new PluginError('unavailable', errorText(cause), { cause });
          }
          if (service === undefined) {
            throw new PluginError(
              'unavailable',
              'Service unavailable. Most services need an open workspace'
            );
          }
          return service;
        },
      },
      editor: {
        registerSchema: (schema: BlockSchemaType) => {
          configureOnly();
          const store = this.options.modules['@blocksuite/affine/store'] as {
            BlockSchema: typeof BlockSchema;
            BlockSchemaExtension: typeof BlockSchemaExtension;
            internalPrimitives: typeof internalPrimitives;
            Text: typeof Text;
          };
          try {
            store.BlockSchema.parse(schema);
          } catch (cause) {
            throw new PluginError('invalid', errorText(cause), { cause });
          }
          const flavour = schema.model.flavour;
          if (
            !entry.manifest.contributes.blockFlavours.includes(flavour) ||
            this.schemas.has(flavour)
          ) {
            throw new PluginError(
              'invalid',
              `Undeclared or duplicate block flavour: ${flavour}`
            );
          }
          const props = schema.model.props?.(store.internalPrimitives);
          if (
            !(props?.text instanceof store.Text) &&
            typeof props?.text !== 'string'
          ) {
            throw new PluginError(
              'invalid',
              `Block ${flavour} requires a text fallback`
            );
          }
          const extension = store.BlockSchemaExtension(schema);
          this.schemaExtensions.add(extension);
          this.schemas.set(flavour, schema);
          const token = this.register(
            entry,
            this.stores,
            () => extension,
            true
          );
          return lifetime.add(() => {
            token.dispose();
            this.schemas.delete(flavour);
          }, 'host:extension');
        },
        registerView: (scopes: string[], build: Build) => {
          lifetime.assertActive();
          return this.register(
            entry,
            this.views,
            scope => (scopes.includes(scope) ? build(scope) : []),
            true
          );
        },
        registerStore: (build: Build) => {
          lifetime.assertActive();
          if (entry.manifest.contributes.blockFlavours.length) {
            configureOnly();
          }
          return this.register(entry, this.stores, build, true);
        },
        onDidCreate: (cb: Handler) => {
          lifetime.assertActive();
          return lifetime.add(
            this.created.subscribe(lifetime.timed('event:editor.create', cb)),
            'event:editor.create'
          );
        },
      },
    };
  }
}
