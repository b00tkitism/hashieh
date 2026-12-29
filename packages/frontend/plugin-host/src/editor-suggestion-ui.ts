import { I18n } from '@affine/i18n';
import type { AffineInlineEditor } from '@blocksuite/affine/shared/types';
import {
  BlockSelection,
  type EditorHost,
  TextSelection,
} from '@blocksuite/affine/std';
import type {
  LinkedMenuGroup,
  LinkedMenuItem,
} from '@blocksuite/affine/widgets/linked-doc';
import { computed, effect } from '@preact/signals-core';
import { html } from 'lit';
import type * as Y from 'yjs';

import { isPlainText } from './caret';
import { host } from './runtime';
import { isLocked } from './selection';
import { blockRevision } from './targets';
import { formatAt } from './text-diff';
import { notify } from './toasts';

function changed() {
  notify(I18n.t('com.affine.plugins.global-search.changed'), {
    kind: 'warning',
  });
}

function target(editor: EditorHost, id: string) {
  const { store } = editor;
  const blocks = store.spaceDoc.getMap<Y.Map<unknown>>('blocks');
  const revision = blockRevision(blocks, id);
  const model = store.getBlock(id)?.model;
  const workspace = store.workspace.id;
  const docId = store.id;
  return {
    workspace,
    docId,
    live: () =>
      !!model &&
      editor.isConnected &&
      host?.input.current() === editor &&
      store === editor.store &&
      !store.readonly &&
      store.isEditable(id) &&
      !isLocked(editor, id) &&
      store.getBlock(id)?.model === model &&
      blockRevision(blocks, id) === revision,
  };
}

/** AFFiNE converts [[ and 【【 to @ before it opens its shared inline picker. */
export function pluginInlineSuggestions(
  query: string,
  editor: EditorHost,
  inline: AffineInlineEditor,
  signal: AbortSignal,
  dismiss: () => void
): LinkedMenuGroup[] {
  const input = host?.input;
  if (!input?.suggestions.any || signal.aborted || inline.isComposing)
    return [];
  const block =
    inline.rootElement?.closest<HTMLElement>('[data-block-id]')?.dataset
      .blockId;
  const caret = inline.getInlineRange();
  if (!block || !caret || caret.length) return [];
  const model = editor.store.getBlock(block)?.model;
  if (
    !model ||
    !['affine:paragraph', 'affine:list'].includes(model.flavour) ||
    model.text?.yText !== inline.yText
  )
    return [];
  const before = '@' + query;
  const offset = caret.index - before.length;
  if (offset < 0 || inline.yText.length > 65536) return [];
  const origin = target(editor, block);
  const live = () => {
    const now = inline.getInlineRange();
    return (
      origin.live() &&
      !inline.isReadonly &&
      !inline.isComposing &&
      !!inline.rootElement?.isConnected &&
      inline.yText === model.text?.yText &&
      now?.index === offset + before.length &&
      !now.length &&
      inline.yTextString.slice(offset, now.index) === before &&
      isPlainText(editor, block, offset, before.length)
    );
  };
  return input.suggestions
    .open(
      {
        ...origin,
        surface: 'inline',
        live,
        replacement: { text: inline.yText, offset, length: before.length },
      },
      query,
      signal
    )
    .map(group => ({
      name: group.name,
      items: computed<LinkedMenuItem[]>(() =>
        group.items.value.map(row => ({
          key: row.key,
          icon: html`<span aria-hidden="true"
            >${row.kind === 'note' ? '▤' : row.kind === 'url' ? '↗' : '¶'}</span
          >`,
          name: html`<bdi dir=${row.kind === 'url' ? 'ltr' : 'auto'}
            >${row.name}</bdi
          >`,
          ariaLabel: row.name,
          async action() {
            const saved = await row.choose(choice => {
              const text =
                choice.kind === 'note'
                  ? ' '
                  : choice.kind === 'url'
                    ? choice.url
                    : choice.text;
              const attrs = formatAt(inline.yText, offset);
              delete attrs.link;
              if (choice.kind === 'note')
                attrs.reference = { type: 'LinkedPage', pageId: choice.docId };
              if (choice.kind === 'url') attrs.link = choice.url;
              editor.store.captureSync();
              // The trigger and its exact query are replaced in a single undo
              // step. Do not run native cleanup a second time on the new text.
              inline.transact(() => {
                inline.yText.delete(offset, before.length);
                inline.yText.insert(offset, text, attrs);
              });
              inline.setInlineRange({ index: offset + text.length, length: 0 });
              editor.store.captureSync();
              dismiss();
            });
            if (!saved && !signal.aborted) changed();
          },
        }))
      ),
    }));
}

type LinkItem = {
  id: string;
  title: string;
  group: { id: string; label: string };
  choose: (apply: (id: string) => void) => void;
};

/** Suggest existing notes to Insert Link. Never open a website or trigger a
 * preview request, and keep the native command in charge of the insertion. */
export function pluginLinkSuggestions(
  editor: EditorHost,
  query: string,
  signal: AbortSignal,
  update: (items: LinkItem[]) => void
) {
  const input = host?.input;
  if (!input?.suggestions.any || signal.aborted) return;
  const anchor = () =>
    editor.selection.find(TextSelection)?.blockId ??
    editor.selection.find(BlockSelection)?.blockId;
  const id = anchor();
  if (!id) return;
  const origin = target(editor, id);
  const live = () => origin.live() && anchor() === id;
  const groups = input.suggestions.open(
    { ...origin, surface: 'insert-link', live },
    query,
    signal
  );
  if (!groups.length) return;
  const unwatch = effect(() => {
    const items: LinkItem[] = groups.flatMap(group =>
      group.items.value.map(row => ({
        group: { id: group.key, label: group.name },
        id: row.key,
        title: row.name,
        choose(apply: (id: string) => void) {
          row
            .choose(choice => {
              if (choice.kind === 'note') apply(choice.docId);
            })
            .then(saved => {
              if (!saved && !signal.aborted) changed();
            })
            .catch(changed);
        },
      }))
    );
    if (!signal.aborted) update(items);
  });
  signal.addEventListener('abort', unwatch, { once: true });
}
