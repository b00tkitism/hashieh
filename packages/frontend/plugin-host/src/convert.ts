import { Container } from '@blocksuite/affine/global/di';
import {
  defaultImageProxyMiddleware,
  docLinkBaseURLMiddleware,
  filePathMiddleware,
  HtmlAdapter,
  MarkdownAdapter,
  replaceIdMiddleware,
  titleMiddleware,
} from '@blocksuite/affine/shared/adapters';
import {
  type BlockSnapshot,
  type DocMeta,
  type DocSnapshot,
  DocSnapshotSchema,
  type ExtensionType,
  getAssetName,
  nanoid,
  type Store,
  Transformer,
  type TransformerMiddleware,
} from '@blocksuite/affine/store';
import * as Y from 'yjs';

import { getStoreManager } from '../../core/src/blocksuite/manager/store';
import { getAFFiNEWorkspaceSchema } from '../../core/src/modules/workspace/global-schema';
import { WorkspaceImpl } from '../../core/src/modules/workspace/impls/workspace';
import { blockRefs } from './blob-refs';
import type { Content } from './copy-blocks';
import { PluginError } from './errors';
import { snapshotMiddleware } from './snapshot';

export type Format = 'markdown' | 'html' | 'snapshot';
export type Asset = { path: string; blob: Blob };
type Source = {
  /** The workspace, for links between notes. */
  id: string;
  titles: DocMeta[];
  readFile(key: string): Promise<Blob | null>;
  /** On top of those of the app. */
  extensions?: ExtensionType[];
};

const types: Record<Format, string> = {
  markdown: 'text/markdown',
  html: 'text/html',
  snapshot: 'application/json',
};
const textKey = '$blocksuite:internal:text$';
const textOf = (value: string) => ({
  [textKey]: true,
  delta: value ? [{ insert: value }] : [],
});

/** The native converters, working in a workspace that is only in memory. */
function converter({ id, titles, readFile, extensions = [] }: Source) {
  const files = new Map<string, Blob>();
  const collection = new WorkspaceImpl({
    id,
    rootDoc: new Y.Doc({ guid: 'convert:' + nanoid() }),
    blobSource: {
      name: 'convert',
      readonly: false,
      get: async key => files.get(key) ?? readFile(key),
      set: async (key, file) => {
        files.set(key, file);
        return key;
      },
      delete: async key => void files.delete(key),
      list: async () => [...files.keys()],
    },
  });
  collection.meta.initialize();
  const container = new Container();
  getStoreManager()
    .config.init()
    .value.get('store')
    .concat(extensions)
    .forEach(extension => extension.setup(container));
  const provider = container.provider();
  const job = (...middlewares: TransformerMiddleware[]) =>
    new Transformer({
      schema: getAFFiNEWorkspaceSchema(),
      blobCRUD: collection.blobSync,
      docCRUD: {
        create: key =>
          collection.createDoc(key).getStore({ id: key, extensions }),
        get: key =>
          collection.getDoc(key)?.getStore({ id: key, extensions }) ?? null,
        delete: key => collection.removeDoc(key),
      },
      middlewares: [
        snapshotMiddleware(),
        docLinkBaseURLMiddleware(id),
        titleMiddleware(titles),
        ...middlewares,
      ],
    });
  return { collection, files, job, provider };
}

function* walk(block: BlockSnapshot): Generator<BlockSnapshot> {
  yield block;
  for (const child of block.children) {
    yield* walk(child);
  }
}

/** The files that blocks show, and those that plugins keep for them. */
function filesOf(root: BlockSnapshot) {
  const keys = new Set<string>();
  for (const block of walk(root)) {
    const { sourceId } = block.props;
    if (typeof sourceId === 'string' && sourceId) {
      keys.add(sourceId);
    }
    const { pluginData } = block as {
      pluginData?: Record<string, Record<string, unknown>>;
    };
    for (const name of Object.keys(
      pluginData?.[blockRefs + ':records'] ?? {}
    )) {
      keys.add(name.slice(name.indexOf(':') + 1));
    }
  }
  return keys;
}

/**
 * A custom block with the hidden line around it, which can hold its text and
 * the blocks in it. The same as `draftWithMirror` in BlockSuite.
 */
function withLine(store: Store, block: BlockSnapshot, parent?: BlockSnapshot) {
  if (!parent || store.getMirror(block.id)?.id !== parent.id) {
    return block;
  }
  const { frames } = store.schema.get(block.flavour)?.model ?? {};
  return frames?.includes('children')
    ? parent
    : { ...parent, children: [block] };
}

/** Only these blocks, with what is below them, in the order of the note. */
function select(store: Store, root: BlockSnapshot, ids: string[]) {
  const wanted = new Set(ids);
  const found: BlockSnapshot[] = [];
  const visit = (block: BlockSnapshot, parent?: BlockSnapshot) => {
    if (wanted.has(block.id)) {
      const whole = withLine(store, block, parent);
      found.push(whole);
      for (const { id } of walk(whole)) {
        wanted.delete(id);
      }
    } else {
      block.children.forEach(child => visit(child, block));
    }
  };
  visit(root);
  if (wanted.size) {
    throw new PluginError('not_found', `Unknown block: ${[...wanted][0]}`);
  }
  const note = root.children.find(({ flavour }) => flavour === 'affine:note');
  return {
    ...root,
    props: { ...root.props, title: textOf('') },
    children: note ? [{ ...note, children: found }] : [],
  };
}

const escape = (value: string) =>
  value.replace(/[&<>"]/g, sign => `&#${sign.charCodeAt(0)};`);

export async function exportNote(
  source: Source,
  {
    id,
    content,
    format,
    blockIds,
    omitFiles = false,
    signal,
  }: {
    id: string;
    content: Uint8Array;
    format: Format;
    blockIds?: string[];
    /** Internal snapshot preflight before the user approves reading files. */
    omitFiles?: boolean;
    signal: AbortSignal;
  }
) {
  const { collection, job: newJob, provider } = converter(source);
  try {
    const document = collection.createDoc(id);
    document.load();
    Y.applyUpdate(document.spaceDoc, content);
    const job = newJob();
    const store = document
      .getStore({ id, extensions: source.extensions })
      .load();
    const snapshot = job.docToSnapshot(store);
    if (!snapshot) {
      throw new PluginError('unavailable', 'The note could not be read');
    }
    const title = source.titles.find(meta => meta.id === id)?.title ?? '';
    snapshot.meta = { ...snapshot.meta, id, title };
    if (blockIds) {
      snapshot.blocks = select(store, snapshot.blocks, blockIds);
    }
    const warnings: string[] = [];
    const { assetsManager: assets } = job;
    const keys =
      format === 'snapshot' && omitFiles ? [] : filesOf(snapshot.blocks);
    for (const key of keys) {
      await assets.readFromBlob(key).catch(() => {});
      signal.throwIfAborted();
      if (!assets.getAssets().has(key)) {
        warnings.push(`Missing file: ${key}`);
      }
    }
    let text = '';
    let used: Iterable<string> = keys;
    if (format === 'snapshot') {
      text = JSON.stringify(snapshot);
    } else {
      const adapter = new (
        format === 'markdown' ? MarkdownAdapter : HtmlAdapter
      )(job, provider);
      const left = new Map<string, number>();
      for (const node of walk(snapshot.blocks)) {
        const isKnown = adapter.blockMatchers.some(matcher =>
          matcher.fromMatch({ node, parent: null, prop: null, index: null })
        );
        const elements = Object.keys(node.props.elements ?? {}).length;
        const isCanvas = node.flavour === 'affine:surface';
        if (isCanvas ? elements || node.children.length : !isKnown) {
          left.set(node.flavour, (left.get(node.flavour) ?? 0) + 1);
        }
      }
      left.forEach((count, flavour) =>
        warnings.push(`Left out: ${flavour} (${count})`)
      );
      // The adapter puts the title into the page as it is.
      const meta = { ...snapshot.meta, title: escape(blockIds ? '' : title) };
      const result = await adapter.fromDocSnapshot({
        snapshot: { ...snapshot, meta },
        assets,
      });
      text = blockIds ? result.file.replace('<h1></h1>', '') : result.file;
      used = new Set(result.assetsIds);
    }
    signal.throwIfAborted();
    return {
      data: new Blob([text], { type: types[format] }),
      assets: [...used]
        .filter(key => assets.getAssets().has(key))
        .map((key): Asset => {
          const blob = assets.getAssets().get(key) as Blob;
          const name = getAssetName(assets.getAssets(), key);
          return { path: `assets/${name}`, blob };
        }),
      warnings,
    };
  } finally {
    collection.dispose();
  }
}

async function hash(blob: Blob) {
  const { sha } = await import('@blocksuite/global/utils');
  return sha(await blob.arrayBuffer());
}

/** Properties at the top of a Markdown file, as other apps write them. */
function frontMatter(text: string) {
  const found = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(
    text
  );
  const lines = found?.[1].split(/\r?\n/) ?? [];
  // Otherwise it is a line above and one below some text.
  if (!found || !lines.every(line => /^(?:[\w -]+:|\s|-|#|$)/.test(line))) {
    return { body: text, keys: [] };
  }
  const values = lines.flatMap(line => {
    const [, key, value] = /^([\w -]+?)\s*:\s*(.*)$/.exec(line) ?? [];
    return key ? [[key, value.replace(/^(["'])(.*)\1$/, '$2')]] : [];
  });
  return {
    body: text.slice(found[0].length),
    title: values.find(([key]) => key === 'title')?.[1],
    keys: values.map(([key]) => key).filter(key => key !== 'title'),
  };
}

function readSnapshot(text: string): DocSnapshot {
  try {
    return DocSnapshotSchema.parse(JSON.parse(text)) as DocSnapshot;
  } catch (cause) {
    throw new PluginError('invalid', 'Expected an exported note', { cause });
  }
}

export type Imported = Content & {
  title: string;
  files: Map<string, Blob>;
  warnings: string[];
  dispose(): void;
};

/** Convert everything. Nothing outside of memory changes. */
export async function readContent(
  source: Source,
  {
    text,
    format,
    title,
    assets,
    signal,
  }: {
    text: string;
    format: Format;
    title?: string;
    assets: Asset[];
    signal: AbortSignal;
  },
  // Host-verified immutable archive blobs shared by several staged notes.
  verifiedFiles?: ReadonlyMap<Blob, string>
): Promise<Imported> {
  const { collection, files, job: newJob, provider } = converter(source);
  try {
    const warnings: string[] = [];
    const origins = new Map<string, string>();
    const references = new Map<string, string>();
    const isWhole = format === 'snapshot';
    const job = newJob(
      defaultImageProxyMiddleware,
      filePathMiddleware('index'),
      ({ slots }) => {
        // New IDs are written into the snapshot itself.
        const known = new WeakMap<object, string>();
        const before = slots.beforeImport.subscribe(event => {
          if (event.type === 'page' && isWhole) {
            for (const block of walk(event.snapshot.blocks)) {
              known.set(block, block.id);
            }
          }
        });
        const after = slots.afterImport.subscribe(event => {
          const from =
            event.type === 'block' ? known.get(event.snapshot) : undefined;
          if (event.type === 'block' && from !== undefined) {
            origins.set(event.model.id, from);
            const { flavour, props } = event.snapshot;
            if (flavour === 'affine:surface-ref' && props.reference) {
              references.set(event.model.id, String(props.reference));
            }
          }
        });
        return () => {
          before.unsubscribe();
          after.unsubscribe();
        };
      },
      replaceIdMiddleware(collection.idGenerator)
    );
    const { assetsManager } = job;
    for (const { path, blob } of assets) {
      const key = verifiedFiles?.get(blob) ?? (await hash(blob));
      const name = path.split('/').at(-1) ?? path;
      assetsManager.getAssets().set(key, new File([blob], name, blob));
      const clean = path.replace(/^(?:\.?\/)+/, '');
      assetsManager.getPathBlobIdMap().set(clean, key);
      signal.throwIfAborted();
    }
    let snapshot: DocSnapshot;
    let found = title;
    if (isWhole) {
      snapshot = readSnapshot(text);
      found ??= snapshot.meta.title;
      if (snapshot.blocks.flavour !== 'affine:page') {
        throw new PluginError('invalid', 'Expected an exported note');
      }
    } else if (format === 'markdown') {
      const { body, title: name, keys } = frontMatter(text);
      found ??= name;
      if (keys.length) {
        warnings.push(`Left out: front matter (${keys.join(', ')})`);
      }
      snapshot = await new MarkdownAdapter(job, provider).toDocSnapshot({
        file: body,
        assets: assetsManager,
      });
    } else {
      snapshot = await new HtmlAdapter(job, provider).toDocSnapshot({
        file: text,
        assets: assetsManager,
      });
      found ??= new DOMParser().parseFromString(text, 'text/html').title.trim();
    }
    signal.throwIfAborted();
    // The adapters make an image without a file if they cannot find it.
    const clean = (block: BlockSnapshot) => {
      block.children = block.children.filter(child => {
        const isEmpty =
          child.flavour === 'affine:image' && !child.props.sourceId;
        if (isEmpty) {
          warnings.push('Left out: a picture whose file is missing');
        }
        clean(child);
        return !isEmpty;
      });
    };
    clean(snapshot.blocks);
    for (const key of filesOf(snapshot.blocks)) {
      if (!assetsManager.getAssets().has(key)) {
        const known = await source.readFile(key);
        signal.throwIfAborted();
        if (!known) {
          warnings.push(`Missing file: ${key}`);
        }
      } else {
        await assetsManager.writeToBlob(key);
      }
    }
    snapshot.blocks.props.title = textOf(found ?? '');
    const store = await job.snapshotToDoc(snapshot);
    signal.throwIfAborted();
    const notes = store?.root?.children.filter(
      ({ flavour }) => flavour === 'affine:note'
    );
    if (!store || !notes) {
      throw new PluginError('invalid', 'The content could not be converted');
    }
    return {
      doc: store.spaceDoc,
      blocks: notes.flatMap(note => note.children.map(({ id }) => id)),
      isWhole,
      origins,
      references,
      title: found ?? '',
      files,
      warnings,
      dispose: () => collection.dispose(),
    };
  } catch (error) {
    collection.dispose();
    throw error;
  }
}

/** Reads Markdown for a view. It downloads nothing and changes nothing. */
export function markdownReader(source: Source) {
  const { collection, job: newJob, provider } = converter(source);
  // The view looks for notes itself, and keeps the text of the link.
  const job = newJob(({ adapterConfigs }) => {
    adapterConfigs.delete('docLinkBaseUrl');
  });
  const adapter = new MarkdownAdapter(job, provider);
  const { blockMatchers } = adapter;
  const flavour = 'affine:image';
  const index = blockMatchers.findIndex(matcher => matcher.flavour === flavour);
  // The native one downloads pictures.
  blockMatchers.splice(index, index < 0 ? 0 : 1, {
    flavour,
    toMatch: ({ node }) => node.type === 'image',
    fromMatch: () => false,
    toBlockSnapshot: {
      enter({ node }, { walkerContext }) {
        if (node.type === 'image') {
          const props = { url: node.url, caption: node.alt ?? '' };
          walkerContext
            .openNode(
              { type: 'block', id: nanoid(), flavour, props, children: [] },
              'children'
            )
            .closeNode();
        }
      },
    },
    fromBlockSnapshot: {},
  });
  return {
    async read(markdown: string) {
      const { blocks } = await adapter.toDocSnapshot({
        file: markdown,
        assets: job.assetsManager,
      });
      return blocks.children.flatMap(({ flavour, children }) =>
        flavour === 'affine:note' ? children : []
      );
    },
    dispose: () => collection.dispose(),
  };
}
