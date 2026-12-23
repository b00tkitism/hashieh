// sdk-contract.mjs compiles this file against the SDK's own declarations.
// The host never imports them, so a changed argument or result would
// otherwise reach plugin authors as a runtime failure in correct code.
import type * as SDK from '@affine-ext/api';
import type { CoreServices } from '@affine-ext/internals/services';
import type { LiveData } from '@toeverything/infra';
import type { z } from 'zod';

import type { createContext } from '../src/context';
import type { coreServices } from '../src/core-services';
import type { PluginError } from '../src/errors';
import type { ExtensionRegistry } from '../src/extension-registry';
import type { manifest } from '../src/manifest';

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
  context.canvas satisfies Strict<SDK.CanvasAccess>;
  context.tasks satisfies Strict<SDK.Tasks>;
  context.diagnostics satisfies Strict<SDK.Diagnostics>;
  context.clipboard satisfies Strict<SDK.ClipboardAccess>;
  context.files satisfies Strict<SDK.Files>;
  context.commands satisfies Strict<SDK.Commands>;
  context.selection satisfies Strict<SDK.SelectionAccess>;
  context.settings satisfies Strict<SDK.Settings>;
  context.workspaces satisfies Strict<SDK.Workspaces>;
  context.search satisfies Strict<SDK.Search>;
  context.net satisfies Strict<SDK.Network>;
  context.permissions satisfies Strict<SDK.Permissions>;
  context.secrets satisfies Strict<SDK.Secrets>;
  context.auth satisfies Strict<SDK.Auth>;
  context.env satisfies Strict<SDK.PluginContext['env']>;
  storage.local satisfies Strict<SDK.LocalStorage>;
  storage.device satisfies Strict<SDK.ObservableStorage>;
  storage.workspace satisfies Strict<SDK.ObservableStorage>;
  storage.blobs satisfies Strict<SDK.Blobs>;
  docs satisfies Strict<SDK.Docs>;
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
}

// AFFiNE's classes have private fields and their live values can be written,
// so no other declaration is assignable to them. Compare what a plugin sees:
// each value it can read, and each argument it can pass.
type Visible<T> = T extends string | number | boolean | null | undefined
  ? T
  : T extends LiveData<infer Value>
    ? { live: Visible<Value> }
    : T extends (...args: infer Args) => infer Result
      ? (...args: Args) => Visible<Result>
      : T extends Set<infer Item>
        ? { items: Visible<Item> }
        : T extends Map<infer Key, infer Item>
          ? { keys: Key; items: Visible<Item> }
          : T extends Promise<infer Value>
            ? { promised: Visible<Value> }
            : T extends object
              ? { [K in keyof T]: Visible<T[K]> }
              : T;
type Instances<T> = {
  [K in keyof T]: T[K] extends abstract new (...args: never) => infer Service
    ? Visible<Service>
    : never;
};

export function services(host: Instances<typeof coreServices>) {
  host satisfies Instances<CoreServices>;
  true satisfies Same<typeof coreServices, CoreServices>;
  // @ts-expect-error A service is missing.
  ({}) as Omit<typeof host, 'TagService'> satisfies Instances<CoreServices>;
  // @ts-expect-error A live value has another type.
  host.OrganizeService satisfies {
    folderTree: { isLoading$: { live: string } };
  };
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
