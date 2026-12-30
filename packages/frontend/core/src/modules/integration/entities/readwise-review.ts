import { Text } from '@blocksuite/affine/store';

import type { DocsService } from '../../doc';
import type { Doc } from '../../doc/entities/doc';
import type { IntegrationRefStore } from '../store/integration-ref';
import type { ReadwiseStore } from '../store/readwise';
import type {
  ReadwiseBookMap,
  ReadwiseConfig,
  ReadwiseHighlight,
  ReadwiseRefMeta,
  ReadwiseReview,
} from '../type';

const unavailable = () => new Error('Review unavailable');
type Target = {
  docId?: string;
  title: string;
  author: string;
  action: 'new' | 'update' | 'skip';
  updatedAt?: string;
};
type Item = ReadwiseHighlight;
type Input = {
  docs: DocsService;
  refs: IntegrationRefStore;
  source: Pick<ReadwiseStore, 'waitForReview'>;
  settings: Pick<
    ReadwiseConfig,
    'tags' | 'updateStrategy' | 'syncNewHighlights'
  >;
  applyTags: (id: string, tags: string[]) => void;
  integrationId: string;
  review: ReadwiseReview;
  highlights: Item[];
  books: ReadwiseBookMap;
};

async function ready(doc: Doc, signal: AbortSignal) {
  const lifecycle = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const stop = () => reject(unavailable());
  lifecycle.throwIfAborted();
  lifecycle.addEventListener('abort', stop, { once: true });
  try {
    doc.waitForSyncReady().then(() => resolve(), stop);
    await promise;
  } finally {
    lifecycle.removeEventListener('abort', stop);
  }
}

// The preview holds a snapshot of the native target and action. The credential
// and per-account integration key never cross the native review boundary.
export async function prepareReadwiseReview(input: Input) {
  const {
    docs,
    refs,
    settings,
    integrationId,
    review,
    highlights,
    books,
    applyTags,
  } = input;
  const tags = settings.tags ?? [];
  if (
    !review.active() ||
    settings.updateStrategy === 'override' ||
    !Array.isArray(tags) ||
    tags.length > 100 ||
    tags.some(tag => typeof tag !== 'string' || tag.length > 256)
  )
    throw unavailable();
  const userDB = refs.userDB;
  const valid = (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!review.active() || userDB !== refs.userDB) throw unavailable();
  };
  const lookup = () => {
    const entries = refs.getRefs({ type: 'readwise', integrationId }, true);
    if (entries.length > 10000) throw unavailable();
    const map = new Map<string, { docId: string; updatedAt: string }>();
    for (const entry of entries) {
      const ref = entry.refMeta as ReadwiseRefMeta;
      if (
        !ref ||
        !['number', 'string'].includes(typeof ref.highlightId) ||
        typeof ref.updatedAt !== 'string' ||
        !Number.isFinite(Date.parse(ref.updatedAt))
      )
        throw unavailable();
      const id = String(ref.highlightId);
      if (map.has(id)) throw unavailable();
      map.set(id, { docId: entry.id, updatedAt: ref.updatedAt });
    }
    return map;
  };
  const refresh = async (signal: AbortSignal) => {
    valid(signal);
    await input.source.waitForReview(refs.reviewTables, signal);
    valid(signal);
  };
  await refresh(review.signal);
  if (!(await review.authorize())) throw unavailable();
  valid(review.signal);
  const associations = lookup();
  const targets = new Map<Item['id'], Target>();
  const expected = (item: Item, map: ReturnType<typeof lookup>) => {
    const target = targets.get(item.id);
    const current = map.get(String(item.id));
    if (
      !target ||
      target.docId !== current?.docId ||
      target.updatedAt !== current?.updatedAt
    )
      throw unavailable();
    if (target.docId && target.action === 'update') {
      const record = docs.list.doc$(target.docId).value;
      if (
        !record ||
        record.trash$.value ||
        record.title$.value !== target.title
      )
        throw unavailable();
    }
    return target;
  };
  for (const item of highlights) {
    valid(review.signal);
    const previous = associations.get(String(item.id));
    const book = books[item.book_id];
    if (!book || targets.has(item.id)) throw unavailable();
    let title = book.title;
    let action: Target['action'] = 'skip';
    if (previous) {
      if (
        settings.updateStrategy === 'append' &&
        Date.parse(item.updated_at) > Date.parse(previous.updatedAt)
      ) {
        if (!(await review.authorize(previous.docId))) throw unavailable();
        valid(review.signal);
        const record = docs.list.doc$(previous.docId).value;
        if (!record || record.trash$.value) throw unavailable();
        title = record.title$.value;
        action = 'update';
      }
    } else if (settings.syncNewHighlights) action = 'new';
    targets.set(item.id, { ...previous, title, action, author: book.author });
  }
  const verify = (signal: AbortSignal, items: Item[]) => {
    valid(signal);
    const current = lookup();
    for (const item of items) expected(item, current);
  };
  verify(review.signal, highlights);

  // The final fresh decision and target check precede a synchronous commit.
  // Provider strings become literal native paragraphs. No Markdown converter,
  // remote assets, external links or silent replacement of an existing block.
  const publish = (item: Item, target: Target, opened?: Doc) => {
    const book = books[item.book_id];
    const paragraph = { text: new Text(item.text) };
    const note = item.note;
    let record;
    if (opened) {
      const doc = opened.blockSuiteDoc;
      const pages = doc.getBlocksByFlavour('affine:page');
      if (doc.readonly || pages.length !== 1 || opened.id !== target.docId)
        throw unavailable();
      doc.transact(() => {
        const section = doc.addBlock('affine:note', {}, pages[0].id);
        doc.addBlock('affine:paragraph', paragraph, section);
        if (note)
          doc.addBlock('affine:paragraph', { text: new Text(note) }, section);
      });
      record = opened.record;
    } else {
      if (target.docId || target.action !== 'new') throw unavailable();
      record = docs.createDoc({
        title: target.title,
        docProps: {
          paragraph,
          onStoreLoad(doc, { noteId }) {
            if (note)
              doc.addBlock(
                'affine:paragraph',
                { text: new Text(note) },
                noteId
              );
          },
        },
      });
      record.setMeta({ title: target.title });
    }
    const config = {
      type: 'readwise' as const,
      integrationId,
      refMeta: { highlightId: item.id, updatedAt: item.updated_at },
    };
    if (opened) refs.updateRef(record.id, config);
    else refs.createRef(record.id, config);
    record.updateProperties({
      integrationType: 'readwise',
      'readwise:author': book.author,
      'readwise:readwise_url': item.readwise_url,
      'readwise:created_at': item.created_at,
      'readwise:updated_at': item.updated_at,
    });
    applyTags(record.id, tags);
  };
  let used = false;
  async function commit(
    ids: Item['id'][],
    signal: AbortSignal,
    progress: (value: number) => void
  ) {
    if (used || !ids.length) throw unavailable();
    used = true;
    const selection = new Set(ids);
    const items = highlights.filter(item => selection.has(item.id));
    if (items.length !== ids.length) throw unavailable();
    await refresh(signal);
    verify(signal, items);
    let done = 0;
    for (const item of items) {
      valid(signal);
      const target = targets.get(item.id);
      if (!target) throw unavailable();
      if (target.action !== 'skip') {
        if (target.docId && !(await review.authorize(target.docId)))
          throw unavailable();
        valid(signal);
        const opened = target.docId ? docs.open(target.docId) : undefined;
        try {
          if (opened) await ready(opened.doc, signal);
          valid(signal);
          if (!(await review.authorize(target.docId))) throw unavailable();
          valid(signal);
          expected(item, lookup());
          publish(item, target, opened?.doc);
        } finally {
          opened?.release();
        }
      }
      progress(++done / items.length);
    }
    valid(signal);
  }
  return { targets, commit };
}

export type ReadwisePlan = Awaited<ReturnType<typeof prepareReadwiseReview>>;
