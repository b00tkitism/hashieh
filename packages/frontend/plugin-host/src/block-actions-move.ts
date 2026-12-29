import type { NoteBlockModel } from '@blocksuite/affine/model';

import type { AccessContext } from './access-session';
import { capture, copyTree } from './block-actions-copy';
import { change } from './block-actions-native';
import {
  type ActionState,
  invalid,
  owner,
  type Result,
} from './block-actions-state';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import type { DataContext } from './doc-handle';
import { whenSaved } from './doc-writes';
import { stableText } from './json';
import type { NativePage } from './native-page';

function destination(to: NativePage, flavour: string) {
  const { api } = to;
  const { store } = api.writable();
  const notes = store.getModelsByFlavour('affine:note') as NoteBlockModel[];
  const page = notes.find(note => note.isPageBlock());
  if (
    !page ||
    !api.isReachable(page.id) ||
    !store.schema.safeValidate(flavour, 'affine:note')
  )
    throw invalid();
  const { holder } = owner(to, page.id);
  if (api.get(holder).get('sys:flavour') !== 'affine:page') throw invalid();
  api.assertPlaced(page.id);
  const children = api.children(page.id);
  return { id: page.id, index: children.length, previous: children.at(-1) };
}

async function delivered({ session, doc }: NativePage) {
  if (!session.core.local)
    await session.request(signal =>
      doc.whenSynced({ stage: 'server', signal })
    );
}

/** Different notes have independent Y.Docs and undo histories. The destination
 * must survive both a local save and the cloud delivery barrier before the
 * source can be removed. An interrupted move always favours keeping the source. */
export async function moveBlock(
  data: DataContext,
  context: AccessContext,
  confirm: ConfirmChange | undefined,
  from: NativePage,
  to: NativePage,
  state: ActionState,
  check: () => void
) {
  const { root, tree, editor } = state;
  const oldId = from.note.id;
  const newId = to.note.id;
  const wanted = [...new Set([newId, ...tree.targets])];
  const authorize = async () => {
    await Promise.all([
      from.authorize(wanted, true),
      to.authorize([oldId], true),
    ]);
    check();
  };
  await Promise.all([delivered(from), delivered(to)]);
  await authorize();
  const location = destination(to, root.flavour);
  const content = capture(from, editor.store, tree);
  const snapshot = stableText(content);
  const proposal = () => ({
    kind: 'move-block' as const,
    doc: { id: oldId, title: from.title(oldId) },
    target: { id: newId, name: to.title(newId) },
    blockId: root.id,
    count: tree.rows.length,
    excerpt: tree.rows
      .map(row => {
        const record = from.api.get(row.id);
        return String(
          record.get('prop:text') ||
            record.get('prop:name') ||
            record.get('prop:latex') ||
            record.get('prop:caption') ||
            ''
        ).trim();
      })
      .filter(Boolean)
      .join(' ')
      .slice(0, 256),
  });
  const first = proposal();
  function unchanged(beforeCopy: boolean) {
    check();
    from.validate(wanted, true);
    to.validate([oldId], true);
    if (
      stableText(proposal()) !== stableText(first) ||
      stableText(capture(from, editor.store, tree)) !== snapshot ||
      (beforeCopy &&
        stableText(destination(to, root.flavour)) !== stableText(location))
    )
      throw stale();
  }
  return confirmedChange<Result>(context, from.session, confirm, async () => ({
    proposal: first,
    authorize: async () => {
      await authorize();
      unchanged(true);
    },
    commit: async () => {
      const copy = change(data, to, () => {
        unchanged(true);
        return copyTree(content, oldId, to, location.id, location.index);
      });
      // A failure from here on must never cause a retry to create another
      // copy. The caller's source version was consumed before the first write.
      await whenSaved(data, to.session.workspace, [newId]);
      try {
        await Promise.all([delivered(to), delivered(from)]);
        await authorize();
        unchanged(false);
        change(data, from, () => {
          unchanged(false);
          if (
            destination(to, root.flavour).id !== location.id ||
            to.api.children(location.id)[location.index] !== copy.result.blockId
          )
            throw stale();
          copy.verify();
          const { store } = from.api.writable();
          if (store !== editor.store) throw stale();
          store.deleteBlock(root.id, { deleteChildren: true });
          if (tree.rows.some(row => from.api.blocks.has(row.id))) throw stale();
          if (
            !from.api.children(root.parent).length &&
            ['affine:note', 'affine:callout'].includes(
              String(from.api.get(root.parent).get('sys:flavour'))
            )
          )
            store.addBlock('affine:paragraph', {}, root.parent);
        });
      } catch {
        // A permission change may also close the caller's read session.
        // Return remappings only while both original notes are still readable.
        await Promise.all([from.authorize([], false), to.authorize([], false)]);
        return { ...copy.result, status: 'copied' };
      }
      await whenSaved(data, from.session.workspace, [oldId]);
      return copy.result;
    },
  }));
}
