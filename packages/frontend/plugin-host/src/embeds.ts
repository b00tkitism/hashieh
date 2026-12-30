import type { AttachmentEmbedConfig } from '@blocksuite/affine/blocks/attachment';
import type { ServiceIdentifier } from '@blocksuite/affine/global/di';
import type { AttachmentBlockModel } from '@blocksuite/affine/model';
import type { EmbedIframeConfig } from '@blocksuite/affine/shared/services';
import type { ExtensionType } from '@blocksuite/affine/store';
import { effect, untracked } from '@preact/signals-core';
import { ref } from 'lit/directives/ref.js';
import { z } from 'zod';

import { defineViews } from './custom-views';
import { type DataContext, watchDocumentAccount } from './doc-handle';
import { parse, PluginError } from './errors';
import { abortable, assertSynchronous, Lifetime } from './lifetime';
import type { MountedView } from './mount';
import type { Entry, Mount } from './plugin';
import { canReadDocument, isDenied } from './read-permission';
import type { modules } from './shared';

const name = z.string().regex(/^[A-Za-z][\w-]*$/);
const callback = <T>() => z.custom<T>(fn => typeof fn === 'function');
const size = z.number().int().min(40).max(4000);
const embed = z
  .object({
    name,
    match: callback<(url: string) => boolean>(),
    src: callback<(url: string) => string | undefined>(),
    allow: z
      .array(
        z.enum([
          'autoplay',
          'clipboard-write',
          'encrypted-media',
          'fullscreen',
          'picture-in-picture',
        ])
      )
      .default([]),
    width: size.default(640),
    height: size.default(480),
  })
  .strict();
/** AFFiNE shows these itself. Its own viewer comes first. */
const native = /^(image|video|audio)\/|^application\/pdf$/;
const viewer = z
  .object({
    name,
    mimeTypes: z
      .array(
        z
          .string()
          .regex(/^[\w.+-]+\/[\w.+-]+$/)
          .toLowerCase()
          .refine(type => !native.test(type), 'AFFiNE shows this type itself')
      )
      .default([]),
    extensions: z
      .array(
        z
          .string()
          .regex(/^[\w-]+(\.[\w-]+)*$/, 'Expected an extension without a dot')
          .toLowerCase()
      )
      .default([]),
    maxBytes: z.number().int().positive().safe(),
    mount: callback<Mount>(),
  })
  .strict()
  .refine(
    ({ mimeTypes, extensions }) => mimeTypes.length + extensions.length > 0,
    'Expected mimeTypes or extensions'
  );

/** The same names as in EmbedIframeConfigExtension and the one for files. */
const provide = (identifierName: string, config: { name: string }) =>
  ({
    name: config.name,
    setup: di => {
      di.addImpl(
        { identifierName, variant: config.name } as ServiceIdentifier<{
          name: string;
        }>,
        () => config
      );
    },
  }) satisfies ExtensionType & { name: string };

/**
 * The address for the iframe. A page of the app itself would share its origin,
 * so that the sandbox would not hold.
 */
function safeAddress(value: unknown) {
  if (typeof value !== 'string' || !URL.canParse(value)) {
    return undefined;
  }
  const url = new URL(value);
  const { protocol, username, password, hostname } = url;
  const domains = [
    globalThis.location?.hostname,
    'affine.pro',
    'affine.fail',
    'toeverything.app',
    'getaffineapp.com',
  ];
  return protocol === 'https:' &&
    !username &&
    !password &&
    // Not an address in the network of the user.
    hostname.includes('.') &&
    !/^[\d.]+$|^\[|\.(localhost|local|internal)$/.test(hostname) &&
    !domains.some(
      domain =>
        domain && (hostname === domain || hostname.endsWith(`.${domain}`))
    )
    ? url
    : undefined;
}

export function linkEmbed(
  input: unknown,
  entry: Entry
): ExtensionType & { name: string } {
  const { lifetime, manifest } = entry;
  const spec = parse(embed, input);
  const ask = <T>(call: () => T) => {
    if (lifetime.disposed) {
      return undefined;
    }
    try {
      const result = call();
      assertSynchronous(result, 'Embed');
      return result;
    } catch (error) {
      lifetime.report(`Embed ${spec.name}`, error);
      return undefined;
    }
  };
  const address = (url: string) => safeAddress(ask(() => spec.src(url)));
  const config: EmbedIframeConfig = {
    name: `${manifest.id}:${spec.name}`,
    match: url => URL.canParse(url) && ask(() => spec.match(url)) === true,
    buildOEmbedUrl: url => address(url)?.href,
    // The note keeps the address of the time when it was embedded.
    validateIframeUrl: (stored, url) =>
      !!url && safeAddress(stored)?.origin === (address(url)?.origin ?? null),
    useOEmbedUrlDirectly: true,
    options: {
      widthInSurface: spec.width,
      heightInSurface: spec.height,
      heightInNote: spec.height,
      widthPercent: 100,
      style: 'border:none;border-radius:8px',
      allow: spec.allow.join('; '),
      allowFullscreen: spec.allow.includes('fullscreen'),
      referrerpolicy: 'strict-origin-when-cross-origin',
      // The site is on another origin, see safeAddress. It keeps its own.
      sandbox:
        'allow-scripts allow-same-origin allow-forms allow-popups allow-presentation',
    },
  };
  return provide('EmbedIframeConfig', config);
}

/** Gives a view a signal that ends with it. Another file needs a new view. */
const withSignal =
  (mount: Mount): Mount =>
  (el, props) => {
    const abort = new AbortController();
    const { signal } = abort;
    let view: MountedView;
    try {
      view = mount(el, { ...props, signal });
      if (typeof view?.dispose !== 'function') {
        abort.abort();
        return view;
      }
    } catch (error) {
      abort.abort();
      throw error;
    }
    return {
      update: (next: Record<string, unknown>) =>
        next.file === props.file && view.update
          ? view.update({ ...next, signal })
          : false,
      dispose() {
        abort.abort();
        view.dispose();
      },
    };
  };

type Access = Pick<DataContext, 'binding' | 'check' | 'watchGrants'> & {
  declareName(name: string): void;
};
export type FileCandidate = {
  name: string;
  rank(model: AttachmentBlockModel, limit: number): number;
};

export function fileViewer(
  shared: typeof modules,
  input: unknown,
  { lifetime, manifest }: Pick<Entry, 'lifetime' | 'manifest'>,
  candidates: Set<FileCandidate>,
  { binding, check, watchGrants, declareName }: Access
): ExtensionType & { name: string } {
  const { html } = shared.lit;
  const spec = parse(viewer, input);
  const mount = withSignal(spec.mount);
  const readable = (model: AttachmentBlockModel) => {
    const { workspace } = binding;
    if (
      !workspace ||
      lifetime.disposed ||
      workspace.openOptions?.isSharedMode ||
      workspace.id !== model.store.workspace.id ||
      isDenied(binding, workspace, model.store.id)
    )
      return false;
    try {
      check('notes.read');
      return true;
    } catch {
      return false;
    }
  };
  const candidate: FileCandidate = {
    name: `${manifest.id}:${spec.name}`,
    rank(model, limit) {
      const { name, type, size } = model.props;
      const mime = type.split(';', 1)[0].trim().toLowerCase();
      if (size > Math.min(spec.maxBytes, limit) || native.test(mime)) return 0;
      const file = name.toLowerCase();
      let rank = spec.mimeTypes.includes(mime) ? Infinity : 0;
      if (!rank)
        for (const suffix of spec.extensions) {
          if (file.endsWith('.' + suffix)) rank = Math.max(rank, suffix.length);
        }
      return rank && readable(model) ? rank : 0;
    },
  };
  declareName(candidate.name);
  candidates.add(candidate);
  lifetime.add(() => candidates.delete(candidate), 'host:extension');

  // Attach all observers to the rendered element, including while bytes load.
  // Never send a late blob to another account, document or replacement file.
  const attach = (model: AttachmentBlockModel, el: Element) => {
    const { workspace, session } = binding;
    const { sourceId, type } = model.props;
    el.textContent = model.props.name;
    if (!workspace || !sourceId || !readable(model)) return;
    const view = new Lifetime();
    const { dispose: close } = lifetime.add(
      () => view.dispose(),
      'host:file-viewer'
    );
    const valid = () =>
      !view.disposed &&
      !session.aborted &&
      model.props.sourceId === sourceId &&
      model.props.type === type &&
      readable(model);
    const refresh = () => {
      if (!valid()) close();
    };
    view.add(() => {
      Object.assign(el, { content: undefined });
      el.textContent = model.props.name;
    });
    const observe = (off?: () => void) => {
      if (off) view.add(off);
    };
    const load = async () => {
      session.addEventListener('abort', close, { once: true });
      view.add(() => session.removeEventListener('abort', close));
      observe(binding.accessChanged.subscribe(refresh));
      observe(watchGrants?.(refresh));
      observe(binding.access?.watch(model.store.id));
      observe(watchDocumentAccount(binding, workspace, close));
      if (!valid()) return close();
      const blob = await abortable(
        view.signal,
        model.store.blobSync.get(sourceId)
      );
      if (!valid()) return close();
      if (!blob)
        throw new PluginError('unavailable', 'The file is not available');
      if (blob.size > Math.min(model.props.size, spec.maxBytes))
        throw new PluginError('invalid', 'The file is too large');
      // The note may still be on screen before the connected tracker has
      // answered. Keep bytes in the host until access is confirmed.
      if (workspace.flavour && workspace.flavour !== 'local') {
        const allowed = await canReadDocument(
          binding,
          view,
          { id: workspace.id },
          model.store.id
        );
        if (!allowed || !valid()) return close();
      }
      const live = { file: new Blob([blob], { type }) };
      observe(
        effect(() => {
          const name = model.props.name$.value;
          untracked(() => {
            if (!valid()) return close();
            Object.assign(el, {
              content: {
                lifetime,
                mount,
                live,
                fallback: name,
                canRetry: true,
                props: { name, docId: model.store.id, blockId: model.id },
              },
            });
          });
        })
      );
    };
    load().catch(error => {
      if (!view.disposed) lifetime.report(`File viewer ${spec.name}`, error);
      close();
    });
    return close;
  };
  const config: AttachmentEmbedConfig = {
    name: candidate.name,
    shouldShowStatus: true,
    // Keep BlockSuite's native lookup untouched. One live owner wins a
    // format, independent of package loading order or the system locale.
    check: (model, limit) => {
      const rank = candidate.rank(model, limit);
      if (!rank) return false;
      for (const other of candidates) {
        if (other === candidate) continue;
        const score = other.rank(model, limit);
        if (score > rank || (score === rank && other.name < candidate.name))
          return false;
      }
      return true;
    },
    render: model => {
      defineViews(shared);
      let stop: (() => void) | undefined;
      const follow = (el?: Element) => {
        stop?.();
        stop = el && attach(model, el);
      };
      return html`<affine-ext-mount
        style="display:block;height:100%"
        contenteditable="false"
        data-range-sync-exclude="true"
        ${ref(follow)}
      ></affine-ext-mount>`;
    },
  };
  return provide('AffineAttachmentEmbedConfigIdentifier', config);
}
