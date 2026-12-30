import type { AttachmentEmbedConfig } from '@blocksuite/affine/blocks/attachment';
import type { ServiceIdentifier } from '@blocksuite/affine/global/di';
import type { AttachmentBlockModel } from '@blocksuite/affine/model';
import type { EmbedIframeConfig } from '@blocksuite/affine/shared/services';
import type { ExtensionType } from '@blocksuite/affine/store';
import { effect, untracked } from '@preact/signals-core';
import { ref } from 'lit/directives/ref.js';
import { until } from 'lit/directives/until.js';
import { z } from 'zod';

import { defineViews } from './custom-views';
import { parse, PluginError } from './errors';
import { assertSynchronous, type Lifetime } from './lifetime';
import type { MountedView } from './mount';
import type { Entry, Mount } from './plugin';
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
    const view: MountedView = mount(el, { ...props, signal });
    if (typeof view?.dispose !== 'function') {
      return view;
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

export function fileViewer(
  shared: typeof modules,
  input: unknown,
  { lifetime, manifest }: { lifetime: Lifetime } & Pick<Entry, 'manifest'>
): ExtensionType & { name: string } {
  const { html } = shared.lit;
  const spec = parse(viewer, input);
  const mount = withSignal(spec.mount);
  const load = async (model: AttachmentBlockModel) => {
    const { sourceId, type } = model.props;
    const blob = sourceId && (await model.store.blobSync.get(sourceId));
    if (!blob) {
      throw new PluginError('unavailable', 'The file is not available');
    }
    if (blob.size > spec.maxBytes) {
      throw new PluginError('invalid', 'The file is too large');
    }
    return new Blob([blob], { type });
  };
  const show = async (model: AttachmentBlockModel) => {
    try {
      const live = { file: await load(model) };
      const content = (name: string) => ({
        lifetime,
        mount,
        props: { name, docId: model.store.id, blockId: model.id },
        live,
        fallback: name,
        canRetry: true,
      });
      let stop: (() => void) | undefined;
      // AFFiNE does not render the viewer again when the file gets a new name.
      const follow = (el?: Element) => {
        stop?.();
        stop =
          el &&
          effect(() => {
            const next = content(model.props.name$.value);
            // The plugin's code must not subscribe this to its own signals.
            untracked(() => Object.assign(el, { content: next }));
          });
      };
      return html`<affine-ext-mount
        style="display:block;height:100%"
        contenteditable="false"
        data-range-sync-exclude="true"
        ${ref(follow)}
      ></affine-ext-mount>`;
    } catch (error) {
      lifetime.report(`File viewer ${spec.name}`, error);
      return model.props.name;
    }
  };
  const config: AttachmentEmbedConfig = {
    name: `${manifest.id}:${spec.name}`,
    shouldShowStatus: true,
    check: ({ props }, limit) => {
      const file = props.name.toLowerCase();
      return (
        !lifetime.disposed &&
        props.size <= Math.min(spec.maxBytes, limit) &&
        (spec.mimeTypes.includes(props.type.toLowerCase()) ||
          spec.extensions.some(extension => file.endsWith(`.${extension}`)))
      );
    },
    render: model => {
      defineViews(shared);
      return html`${until(show(model), model.props.name)}`;
    },
  };
  return provide('AffineAttachmentEmbedConfigIdentifier', config);
}
