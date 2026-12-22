import { I18n } from '@affine/i18n';
import {
  type BlockSnapshot,
  type DocSnapshot,
  isPluginFlavour,
} from '@blocksuite/affine/store';

// Older readers drop both the metadata and every block of a plugin.
function needsPlugin(block: BlockSnapshot): boolean {
  return (
    'pluginData' in block ||
    isPluginFlavour(block.flavour) ||
    block.children.some(needsPlugin)
  );
}

// Pre-plugin readers ignore unknown block fields. Include one readable
// recovery note for the whole archive without changing any exported page.
export function archiveNotice(
  docs: readonly DocSnapshot[],
  generateId: () => string
): DocSnapshot | undefined {
  if (!docs.some(doc => needsPlugin(doc.blocks))) {
    return;
  }
  const title = I18n['com.affine.plugins.archive-title']();
  const text = (insert: string) => ({
    '$blocksuite:internal:text$': true,
    delta: [{ insert }],
  });
  const block = (
    flavour: string,
    props: BlockSnapshot['props'],
    children: BlockSnapshot[] = []
  ): BlockSnapshot => ({
    type: 'block',
    id: generateId(),
    flavour,
    props,
    children,
  });
  const paragraph = block('affine:paragraph', {
    type: 'text',
    text: text(I18n['com.affine.plugins.archive-recovery']()),
  });
  return {
    type: 'page',
    meta: { id: generateId(), title, tags: [], createDate: Date.now() },
    blocks: block('affine:page', { title: text(title) }, [
      block('affine:note', {}, [paragraph]),
    ]),
  };
}
