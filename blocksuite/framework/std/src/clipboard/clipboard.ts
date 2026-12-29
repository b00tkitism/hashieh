import { BlockSuiteError, ErrorCode } from '@blocksuite/global/exceptions';
import type {
  BlockSnapshot,
  Slice,
  Store,
  TransformerMiddleware,
} from '@blocksuite/store';
import DOMPurify from 'dompurify';
import * as lz from 'lz-string';
import rehypeParse from 'rehype-parse';
import { unified } from 'unified';

import { LifeCycleWatcher } from '../extension/index.js';
import { TextSelection } from '../selection/index.js';
import { ClipboardAdapterConfigIdentifier } from './clipboard-adapter.js';
import { PASTE_PLACE, PastePlace } from './paste-place.js';
import { onlyContainImgElement } from './utils.js';

export class Clipboard extends LifeCycleWatcher {
  static override key = 'clipboard';

  protected get _adapters() {
    const adapterConfigs = this.std.provider.getAll(
      ClipboardAdapterConfigIdentifier
    );
    return Array.from(adapterConfigs.values());
  }

  // Need to be cloned to a map for later use
  private readonly _getDataByType = (clipboardData: DataTransfer) => {
    const data = new Map<string, string | File[]>();
    for (const type of clipboardData.types) {
      if (type === 'Files') {
        data.set(type, Array.from(clipboardData.files));
      } else {
        data.set(type, clipboardData.getData(type));
      }
    }
    if (data.get('Files') && data.get('text/html')) {
      const htmlAst = unified()
        .use(rehypeParse)
        .parse(data.get('text/html') as string);

      const isImgOnly =
        htmlAst.children.map(onlyContainImgElement).reduce((a, b) => {
          if (a === 'no' || b === 'no') {
            return 'no';
          }
          if (a === 'maybe' && b === 'maybe') {
            return 'maybe';
          }
          return 'yes';
        }, 'maybe') === 'yes';

      if (isImgOnly) {
        data.delete('text/html');
      }
    }
    return (type: string) => {
      const item = data.get(type);
      if (item) {
        return item;
      }
      const files = (data.get('Files') ?? []) as File[];
      if (files.length > 0) {
        return files;
      }
      return '';
    };
  };

  private readonly _getSnapshotByPriority = async (
    getItem: (type: string) => string | File[],
    doc: Store,
    parent?: string,
    index?: number,
    place?: PastePlace
  ) => {
    const byPriority = Array.from(this._adapters).sort(
      (a, b) => b.priority - a.priority
    );

    for (const { adapter, mimeType } of byPriority) {
      const item = getItem(mimeType);
      if (Array.isArray(item)) {
        if (item.length === 0) {
          continue;
        }
        if (
          // if all files are not the same target type, fallback to */*
          !item
            .map(f => f.type === mimeType || mimeType === '*/*')
            .reduce((a, b) => a && b, true)
        ) {
          continue;
        }
      }
      if (item) {
        const job = this._getJob(place);
        const adapterInstance = new adapter(job, this.std.store.provider);
        const payload = {
          file: item,
          assets: job.assetsManager,
          workspaceId: doc.workspace.id,
          pageId: doc.id,
        };
        const result = await adapterInstance.toSlice(
          payload,
          doc,
          parent,
          index
        );
        if (result) {
          return result;
        }
      }
    }
    return null;
  };

  private _jobMiddlewares: TransformerMiddleware[] = [];

  /** What `follow` waits for, while it starts a paste. */
  private _followed?: Promise<unknown>[];

  copy = async (slice: Slice) => {
    return this.copySlice(slice);
  };

  // Gated by https://developer.mozilla.org/en-US/docs/Glossary/Transient_activation
  copySlice = async (slice: Slice) => {
    const adapterKeys = this._adapters.map(adapter => adapter.mimeType);

    await this.writeToClipboard(async items => {
      const filtered = (
        await Promise.all(
          adapterKeys.map(async type => {
            const item = await this._getClipboardItem(slice, type);
            if (typeof item === 'string') {
              return [type, item];
            }
            return null;
          })
        )
      ).filter((adapter): adapter is string[] => Boolean(adapter));

      return {
        ...items,
        ...Object.fromEntries(filtered),
      };
    });
  };

  duplicateSlice = async (
    slice: Slice,
    doc: Store,
    parent?: string,
    index?: number,
    type = 'BLOCKSUITE/SNAPSHOT'
  ) => {
    const items = {
      [type]: await this._getClipboardItem(slice, type),
    };

    await this._getSnapshotByPriority(
      type => (items[type] as string | File[]) ?? '',
      doc,
      parent,
      index
    );
  };

  /**
   * Run `start`, which sends a paste or a drop to the editor, and wait for its
   * result. What it pastes goes to the place that is selected then, also if
   * something else is selected or the text is edited before the content is
   * ready. The caret then stays with the new selection.
   */
  follow = async (start: () => void) => {
    const followed: Promise<unknown>[] = [];
    this._followed = followed;
    try {
      start();
    } finally {
      this._followed = undefined;
    }
    await Promise.allSettled(followed);
  };

  /** Let `follow` wait for something that a paste or a drop has started. */
  track = <T>(work: Promise<T>) => {
    // Code blocks have a clipboard of their own.
    this.std.clipboard._followed?.push(work);
    return work;
  };

  /** Run `paste` with the place that is selected now, if `follow` started it. */
  private readonly _placed = async <T>(
    doc: Store,
    parent: string | undefined,
    index: number | undefined,
    paste: (place?: PastePlace) => Promise<T>
  ) => {
    if (!this.std.clipboard._followed) {
      return paste();
    }
    const selection = this.std.selection.find(TextSelection) ?? null;
    const place = new PastePlace(doc, selection, parent, index);
    try {
      return await paste(place);
    } finally {
      place.dispose();
    }
  };

  paste = (
    event: ClipboardEvent,
    doc: Store,
    parent?: string,
    index?: number
  ) =>
    this.track(
      this._placed(doc, parent, index, place =>
        this._paste(event, doc, parent, index, place)
      )
    );

  private readonly _paste = async (
    event: ClipboardEvent,
    doc: Store,
    parent?: string,
    index?: number,
    place?: PastePlace
  ) => {
    const data = event.clipboardData;
    if (!data) {
      return;
    }

    try {
      const json = this.readFromClipboard(data);
      const slice = await this._getSnapshotByPriority(
        type => json[type],
        doc,
        parent,
        index,
        place
      );
      if (!slice) {
        throw new BlockSuiteError(
          ErrorCode.TransformerError,
          'No snapshot found'
        );
      }
      return slice;
    } catch {
      const getDataByType = this._getDataByType(data);
      const slice = await this._getSnapshotByPriority(
        type => getDataByType(type),
        doc,
        parent,
        index,
        place
      );
      return slice;
    }
  };

  /**
   * Paste files, without anything else that is on the clipboard. Do not make a
   * paste event for them: Firefox drops the data of events that a page creates.
   */
  pasteFiles = (files: File[], doc: Store, parent?: string, index?: number) =>
    this.track(
      this._placed(doc, parent, index, place =>
        this._getSnapshotByPriority(() => files, doc, parent, index, place)
      )
    );

  pasteBlockSnapshot = async (
    snapshot: BlockSnapshot,
    doc: Store,
    parent?: string,
    index?: number
  ) => {
    return this._getJob().snapshotToBlock(snapshot, doc, parent, index);
  };

  unuse = (middleware: TransformerMiddleware) => {
    this._jobMiddlewares = this._jobMiddlewares.filter(m => m !== middleware);
  };

  use = (middleware: TransformerMiddleware) => {
    this._jobMiddlewares.push(middleware);
  };

  get configs() {
    return this._getJob().adapterConfigs;
  }

  private async _getClipboardItem(slice: Slice, type: string) {
    const job = this._getJob();
    const adapterItem = this.std.getOptional(
      ClipboardAdapterConfigIdentifier(type)
    );
    if (!adapterItem) {
      return;
    }
    const { adapter } = adapterItem;
    const adapterInstance = new adapter(job, this.std.store.provider);
    const result = await adapterInstance.fromSlice(slice);
    if (!result) {
      return;
    }
    return result.file;
  }

  private _getJob(place?: PastePlace) {
    const setPlace: TransformerMiddleware = ({ transformerConfigs }) => {
      transformerConfigs.set(PASTE_PLACE, place);
    };
    const job = this.std.store.getTransformer(
      place ? [setPlace, ...this._jobMiddlewares] : this._jobMiddlewares
    );
    if (place) {
      const { snapshotToSlice } = job;
      job.snapshotToSlice = (snapshot, doc) => {
        const { parent, index } = place.position;
        const slice = snapshotToSlice(snapshot, doc, parent, index);
        // The text is in its place now. The blocks follow without a pause.
        place.dispose();
        return slice;
      };
    }
    return job;
  }

  readFromClipboard(clipboardData: DataTransfer) {
    const items = clipboardData.getData('text/html');
    const sanitizedItems = DOMPurify.sanitize(items);
    const domParser = new DOMParser();
    const doc = domParser.parseFromString(sanitizedItems, 'text/html');
    const dom = doc.querySelector<HTMLDivElement>('[data-blocksuite-snapshot]');
    if (!dom) {
      throw new BlockSuiteError(
        ErrorCode.TransformerError,
        'No snapshot found'
      );
    }
    const json = JSON.parse(
      lz.decompressFromEncodedURIComponent(
        dom.dataset.blocksuiteSnapshot as string
      )
    );
    return json;
  }

  sliceToSnapshot(slice: Slice) {
    const job = this._getJob();
    return job.sliceToSnapshot(slice);
  }

  static compressSnapshot(json: string) {
    return lz.compressToEncodedURIComponent(json);
  }

  /** Wrap a compressed native snapshot without touching the clipboard. */
  static snapshotHTML(snapshot: string, innerHTML: string) {
    return `<div data-blocksuite-snapshot="${snapshot}">${innerHTML}</div>`;
  }

  async writeToClipboard(
    updateItems: <T extends Record<string, unknown>>(items: T) => Promise<T> | T
  ) {
    const items = await updateItems<
      Partial<{
        'text/plain': string;
        'text/html': string;
        'image/png': string | Blob;
      }>
    >({
      'text/plain': '',
      'text/html': '',
      'image/png': '',
    });
    const text = items['text/plain'] ?? '';
    const innerHTML = items['text/html'] ?? '';
    const image = items['image/png'];

    delete items['text/plain'];
    delete items['text/html'];

    const clipboardItems: Record<string, Blob> = {};

    if (image) {
      const type = 'image/png';
      delete items[type];
      if (typeof image === 'string') {
        clipboardItems[type] = new Blob([image], { type });
      } else if (image instanceof Blob) {
        clipboardItems[type] = image;
      }
    }

    if (text.length > 0) {
      const type = 'text/plain';
      clipboardItems[type] = new Blob([text], { type });
    }

    const hasInnerHTML = Boolean(innerHTML.length);
    const isEmpty = Object.keys(clipboardItems).length === 0;

    // If there are no items, fall back to snapshot.
    if (hasInnerHTML || isEmpty) {
      const type = 'text/html';
      const snapshot = Clipboard.compressSnapshot(JSON.stringify(items));
      const html = Clipboard.snapshotHTML(snapshot, innerHTML);
      clipboardItems[type] = new Blob([html], { type });
    }

    await navigator.clipboard.write([new ClipboardItem(clipboardItems)]);
  }
}
