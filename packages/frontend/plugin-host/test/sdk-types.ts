// sdk-contract.mjs compiles this file against the SDK's own declarations.
// The host never imports them, so a changed argument or result would
// otherwise reach plugin authors as a runtime failure in correct code.
import type * as SDK from '@hashieh-ext/api';
import type { CoreScopes, CoreServices } from '@hashieh-ext/internals/services';
import type { LiveData } from '@toeverything/infra';
import type { z } from 'zod';

import type { DocumentToolContext, ToolContext } from '../src/ai-tool-context';
import type { createContext } from '../src/context';
import type { coreScopes, coreServices } from '../src/core-services';
import type { PluginError } from '../src/errors';
import type { ExtensionRegistry } from '../src/extension-registry';
import type { manifest } from '../src/manifest';
import type { ThemeToken } from '../src/theme';

// TypeScript compares method parameters loosely. Function properties are
// compared strictly, so a host cannot quietly accept less than it documents.
type Strict<T> = {
  [K in keyof T]: T[K] extends (...args: infer Args) => infer Result
    ? (...args: Args) => Result
    : T[K];
};

type Context = ReturnType<typeof createContext>;
type Handle = Awaited<ReturnType<Context['docs']['get']>>;
type Canvas = NonNullable<ReturnType<Context['canvas']['current']>>;
type Records = ReturnType<Handle['records']>;
type PublicRecords = ReturnType<SDK.DocHandle['records']>;
type Collection = Awaited<ReturnType<Context['storage']['local']['open']>>;

export function contract(
  context: Context,
  handle: Handle,
  canvas: Canvas,
  records: Records,
  collection: Collection,
  tool: DocumentToolContext,
  workspaceTool: ToolContext,
  configure: ReturnType<ExtensionRegistry['stable']>,
  error: PluginError
) {
  const { docs, plugins, storage, ui } = context;

  // These two return or accept a type the caller chooses. Nothing in the host
  // can check it, so compare the untyped form and everything around them.
  const exports: (id: string) => unknown = plugins.exports;
  const services = { ...plugins, exports: exports as <T>(id: string) => T };
  const register: (slot: string, mount: SDK.Mount) => SDK.Disposable =
    ui.slots.register;
  const slots = { register: register as SDK.Slots['register'] };
  const typed = { ...context, plugins: services, ui: { ...ui, slots } };

  typed satisfies SDK.PluginContext;
  typed satisfies Strict<Omit<SDK.PluginContext, 'plugins' | 'ui'>>;
  context.ai satisfies Strict<SDK.AI>;
  tool satisfies Strict<SDK.AIToolContext>;
  workspaceTool satisfies Strict<SDK.AIWorkspaceToolContext>;
  tool.docs satisfies Strict<SDK.AIToolContext['docs']>;
  tool.search satisfies Strict<SDK.AIToolContext['search']>;
  tool.storage.device satisfies Strict<SDK.AIToolStorage['device']>;
  tool.storage.workspace satisfies Strict<SDK.AIToolStorage['workspace']>;
  tool.storage.local satisfies Strict<SDK.AIToolStorage['local']>;
  tool.storage.blobs satisfies Strict<SDK.AIToolStorage['blobs']>;
  tool.settings satisfies Strict<SDK.AIToolContext['settings']>;
  tool.secrets satisfies Strict<SDK.AIToolContext['secrets']>;
  tool.net satisfies Strict<SDK.AIToolContext['net']>;
  context.canvas satisfies Strict<SDK.CanvasAccess>;
  context.tasks satisfies Strict<SDK.Tasks>;
  context.diagnostics satisfies Strict<SDK.Diagnostics>;
  context.clipboard satisfies Strict<SDK.ClipboardAccess>;
  context.files satisfies Strict<SDK.Files>;
  context.commands satisfies Strict<SDK.Commands>;
  context.selection satisfies Strict<SDK.SelectionAccess>;
  context.editor satisfies Strict<SDK.Editor>;
  context.settings satisfies Strict<SDK.Settings>;
  context.records satisfies Strict<
    Pick<SDK.StructuredRecords, 'loadFields' | 'authorize'>
  >;
  context.workspaces satisfies Strict<SDK.Workspaces>;
  context.search satisfies Strict<SDK.Search>;
  context.net satisfies Strict<SDK.Network>;
  context.permissions satisfies Strict<SDK.Permissions>;
  context.access satisfies Strict<SDK.AccessControl>;
  context.publicLinks satisfies Strict<SDK.PublicLinks>;
  context.documentAccess satisfies Strict<SDK.DocumentAccess>;
  context.invitationLinks satisfies Strict<SDK.InvitationLinks>;
  context.secrets satisfies Strict<SDK.Secrets>;
  context.auth satisfies Strict<SDK.Auth>;
  context.env satisfies Strict<SDK.PluginContext['env']>;
  storage.local satisfies Strict<SDK.LocalStorage>;
  storage.device satisfies Strict<SDK.ObservableStorage>;
  storage.workspace satisfies Strict<SDK.WorkspaceStorage>;
  storage.blobs satisfies Strict<SDK.Blobs>;
  docs satisfies Strict<SDK.Docs>;
  context.tags satisfies Strict<SDK.Tags>;
  context.properties satisfies Strict<SDK.Properties>;
  services satisfies Strict<SDK.PluginServices>;
  ui satisfies Strict<Omit<SDK.PluginUI, 'slots' | 'controls'>>;
  ui.controls satisfies Strict<SDK.Controls>;

  handle satisfies SDK.DocHandle;
  handle satisfies Strict<SDK.DocHandle>;
  handle.presence satisfies Strict<SDK.Presence>;
  records satisfies Strict<PublicRecords>;
  collection satisfies Strict<SDK.LocalCollection>;
  storage.local.writer('', () => undefined) satisfies Strict<SDK.LocalWriter>;
  canvas satisfies SDK.Canvas;
  canvas satisfies Strict<SDK.Canvas>;
  ui.openPanel('', () => ({ dispose() {} })) satisfies Strict<SDK.Panel>;
  configure satisfies Strict<SDK.ConfigureHost>;
  error satisfies SDK.PluginError;
  error.code satisfies SDK.PluginError['code'];
  ({}) as SDK.PluginError['code'] satisfies PluginError['code'];
  // The variables that the SDK names are those that the host defines.
  ({}) as SDK.ThemeToken satisfies ThemeToken;
  ({}) as ThemeToken satisfies SDK.ThemeToken;
}

// AFFiNE's classes have private fields and their live values can be written,
// so no other declaration is assignable to them. TypeScript also stops
// comparing after a few levels of nested types, and accepts an optional field
// that only one side has. So walk through what a plugin sees, and collect the
// path of each value it reads and each argument it passes that differs.
type Plain = string | number | boolean | null | undefined | void;
type Drift<Host, Sdk, Path extends string = '', Depth extends 0[] = []> =
  // A folder contains folders. Any call's result can be ignored.
  Depth['length'] extends 7
    ? never
    : [void, Sdk] extends [Sdk, void]
      ? never
      : [Extract<Host, Plain>] extends [Extract<Sdk, Plain>]
        ? Members<Exclude<Host, Plain>, Exclude<Sdk, Plain>, Path, Depth>
        : Path;
type Members<Host, Sdk, Path extends string, Depth extends 0[]> = [
  Host,
  Sdk,
] extends [never, never]
  ? never
  : [Host] extends [never]
    ? Path
    : [Sdk] extends [never]
      ? Path
      : [Host, Sdk] extends [LiveData<infer A>, LiveData<infer B>]
        ? Drift<A, B, Path, Depth>
        : [Host, Sdk] extends [Promise<infer A>, Promise<infer B>]
          ? Drift<A, B, Path, Depth>
          : [Host, Sdk] extends [Map<infer K, infer A>, Map<infer L, infer B>]
            ? Drift<K, L, Path, Depth> | Drift<A, B, Path, Depth>
            : [Host, Sdk] extends [Set<infer A>, Set<infer B>]
              ? Drift<A, B, Path, Depth>
              : [Host, Sdk] extends [readonly (infer A)[], readonly (infer B)[]]
                ? Drift<A, B, Path, Depth>
                : [Host, Sdk] extends [
                      (...args: infer P) => infer A,
                      (...args: infer Q) => infer B,
                    ]
                  ?
                      | ([Q] extends [P] ? never : Path)
                      | Ignored<P, Q, Path>
                      | Drift<A, B, Path, Depth>
                  : {
                      [K in keyof Sdk & string]: K extends keyof Host
                        ? Drift<Host[K], Sdk[K], `${Path}.${K}`, [...Depth, 0]>
                        : `${Path}.${K}`;
                    }[keyof Sdk & string];
// Arguments and options that the SDK declares and the host does not know.
type Ignored<Host, Sdk, Path extends string> = Sdk extends
  | readonly unknown[]
  | []
  ? number extends Sdk['length']
    ? Host extends readonly (infer Item)[]
      ? Ignored<Item, Sdk[number], Path>
      : never
    : Fields<Host, Sdk, Path, Exclude<keyof Sdk, keyof []>>
  : Sdk extends Date
    ? never
    : Sdk extends object
      ? Fields<Exclude<Host, Plain>, Sdk, Path, keyof Sdk>
      : never;
type Fields<Host, Sdk, Path extends string, Keys> = {
  [K in keyof Sdk & Keys & string]-?: K extends keyof Host
    ? Ignored<Host[K], Sdk[K], `${Path}(${K})`>
    : `${Path}(${K})`;
}[keyof Sdk & Keys & string];
type Instances<T> = {
  [K in keyof T]: T[K] extends abstract new (...args: never) => infer Service
    ? Service
    : never;
};

export function services(
  drift: Drift<Instances<typeof coreServices>, Instances<CoreServices>>
) {
  drift satisfies never;
  true satisfies Same<typeof coreServices, CoreServices>;
  true satisfies Same<typeof coreScopes, CoreScopes>;
}

// Prove that a difference is found at any depth.
interface Folder<Create, Info> {
  readonly tree: { root: Folder<Create, Info> };
  children$: LiveData<Folder<Create, Info>[]>;
  create: Create;
  info$: LiveData<Map<string, Info>>;
}
type Create<Options, Result = string> = (
  name: string,
  options?: Options
) => Promise<Result>;
type Info = { name: string; icon?: string };
type Published = Folder<Create<{ at?: number; show?: boolean }>, Info>;

export function serviceDrift(
  more: Drift<
    Folder<
      Create<{ at?: number | 'end'; show?: boolean; quiet?: true }>,
      Info & { color?: string }
    >,
    Published
  >
) {
  more satisfies never;
  '.tree.root.create' satisfies Drift<
    Folder<Create<{ at?: string; show?: boolean }>, Info>,
    Published
  >;
  '.tree.root.create(1)(show)' satisfies Drift<
    Folder<Create<{ at?: number }>, Info>,
    Published
  >;
  '.children$.create(1)' satisfies Drift<
    Folder<(name: string) => Promise<string>, Info>,
    Published
  >;
  '.children$.children$.create' satisfies Drift<
    Folder<Create<{ at?: number; show?: boolean }, number>, Info>,
    Published
  >;
  '.children$.info$.icon' satisfies Drift<
    Folder<Published['create'], { name: string }>,
    Published
  >;
  '.children$.info$.name' satisfies Drift<
    Folder<Published['create'], { name?: string; icon?: string }>,
    Published
  >;
  '.info$' satisfies Drift<Omit<Published, 'info$'>, Published>;
}

type Manifest = z.input<typeof manifest>;
type Contributes = NonNullable<Manifest['contributes']>;
type Command = NonNullable<Contributes['commands']>[number];
type PublicContributes = NonNullable<SDK.Manifest['contributes']>;
type Same<A, B> = [keyof A, keyof B] extends [keyof B, keyof A] ? true : never;

export function manifests(value: SDK.Manifest) {
  // The SDK type is only the narrower one, so also compare field names.
  value satisfies Manifest;
  true satisfies Same<Manifest, SDK.Manifest>;
  true satisfies Same<Contributes, PublicContributes>;
  true satisfies Same<Command, SDK.Command>;
  true satisfies Same<
    NonNullable<Command['editor']>,
    NonNullable<SDK.Command['editor']>
  >;
}

export function slots(
  slots: SDK.Slots,
  component: SDK.Mount<{ page: number }>
) {
  const end = { dispose() {} };
  slots.register('doc.sidebar', (el, { docId, workspaceId }) => {
    el.title = docId + workspaceId;
    return end;
  });
  slots.register('viewer.pdf.overlay', component);
  slots.register('words.panel', () => end);
  slots.register('words.panel', (_, page: { blobId: string }) => {
    page.blobId satisfies string;
    return end;
  });
  slots.register<'doc.sidebar'>('words.panel', (_, { docId }) => {
    docId satisfies string;
    return end;
  });
  slots.register<{ docId: string }>('doc.sidebar', () => end);
  // @ts-expect-error The slot has no such prop.
  slots.register('doc.sidebar', (el, { docID }) => {
    el.title = docID;
    return end;
  });
  // @ts-expect-error The slot passes other props than the mount needs.
  slots.register('doc.sidebar', component);
}

export function customBlocks(host: SDK.ConfigureHost, doc: SDK.DocHandle) {
  type Card = { front: string; known: boolean; count: number };
  host.registerBlock({
    flavour: 'org.example:card',
    version: 1,
    label: 'Card',
    defaults: { front: '', known: false, count: 0 },
    mount: (el, { props, selected, text }) => {
      props satisfies Card;
      ({}) as Card satisfies typeof props;
      selected satisfies boolean;
      // @ts-expect-error The spec has no such field.
      el.title = text + props.back;
      return { dispose() {} };
    },
  });
  host.registerBlock({
    flavour: 'org.example:old',
    version: 2,
    defaults: { amount: '' },
    storage: {
      defaults: { count: 0 },
      // @ts-expect-error The converted fields are those of the defaults.
      decode: ({ count }) => ({ count }),
      encode: ({ amount }) => ({ count: Number(amount) }),
    },
    mount: () => ({ dispose() {} }),
  });
  host.registerBlock({
    flavour: 'org.example.cards:callout',
    version: 1,
    defaults: { tone: 'info' },
    children: true,
    editableText: true,
    mount: (el, { renderText, renderChildren, text }) => {
      text satisfies string;
      const slots = [renderText(el), renderChildren(el)];
      return { dispose: () => slots.forEach(slot => slot.dispose()) };
    },
  });
  host.registerEmbed({
    name: 'design',
    match: url => url.startsWith('https://design.example.org/'),
    src: () => undefined,
    allow: ['fullscreen'],
  });
  host.registerFileViewer({
    name: 'table',
    extensions: ['csv'],
    maxBytes: 1000,
    mount: (el, { file, name, signal }) => {
      signal satisfies AbortSignal;
      el.title = `${name} ${file.size}`;
      return { dispose() {} };
    },
  });
  // @ts-expect-error It needs a type or an extension.
  host.registerFileViewer({ name: 'none', maxBytes: 1, mount: () => {} });
  host.registerInline({
    name: 'cardsDate',
    fields: ['cardsZone'],
    prefix: '@(',
    suffix: ')',
    mount: (el, { fields, blockId, range }) => {
      const at = range();
      el.title = fields.cardsDate;
      if (at && blockId) {
        const { start } = doc.setInline(
          blockId,
          at.start,
          at.length,
          { cardsDate: 'x', cardsZone: null },
          fields.cardsDate
        );
        start satisfies number;
      }
      return { dispose() {} };
    },
  });
  const card = doc.customBlock<Card>('card');
  card?.props.known satisfies boolean | undefined;
  doc.updateCustomBlock<Card>('card', { props: { known: true } });
  if (card) {
    doc.updateCustomBlock('card', { ...card, text: 'New' }, card);
  }
  doc.updateCustomBlock('card', { text: 'New' }, { expected: card });
  // @ts-expect-error The type of the field is another one.
  doc.updateCustomBlock<Card>('card', { props: { known: 'yes' } });
  doc.moveBlock('card', { before: 'other' });
  doc.moveBlock('card', 'note', 'other');
}

// Prove that drift fails. An unused expectation is itself an error.
export function drift(
  result: Omit<Context, 'assetUrl'> & { assetUrl(path: string): number },
  argument: Omit<Handle, 'setText'> & {
    setText(block: string, text: 'only'): void;
  },
  event: Omit<Collection, 'get'> & {
    get(key: string): Promise<{ revision: number } | undefined>;
  },
  missing: Omit<Canvas, 'selection'>
) {
  // @ts-expect-error A result has a different type.
  result satisfies SDK.Assets;
  // @ts-expect-error An argument accepts fewer values.
  argument satisfies Strict<SDK.DocHandle>;
  // @ts-expect-error A field of an asynchronous result changed.
  event satisfies SDK.LocalCollection;
  // @ts-expect-error A method is missing.
  missing satisfies SDK.Canvas;
}

// sdk-contract.mjs must report each of these.
export function loose(value: {
  plain: any;
  promise: Promise<any>;
  record: Record<string, any>;
  nested: Record<'usage', any>;
  picked: Pick<{ id: any; name: string }, 'id'>;
  optional: Partial<{ id: any }>;
  settled: PromiseSettledResult<any>;
  result(): Promise<Map<string, any>>;
}) {
  return value;
}
