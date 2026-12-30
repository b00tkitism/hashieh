import type { Snapshot } from './native-transfer-snapshot';
import { unavailableTransfer } from './native-transfer-types';

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** Only the detached native snapshot is changed. Attribution is local to
 * the source workspace. Membership, notification and discussion references
 * cannot be moved with a page. Text deltas may occur in nested cells and
 * canvas elements as well as paragraphs. */
export function portablePage(page: Snapshot) {
  const attachments = new Map<string, Set<string>>();
  for (const { flavour, props } of page.blocks.values()) {
    if (flavour !== 'affine:attachment' || typeof props.sourceId !== 'string')
      continue;
    const names = attachments.get(props.sourceId) ?? new Set<string>();
    if (typeof props.name === 'string') names.add(props.name);
    attachments.set(props.sourceId, names);
  }
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!object(value)) return;
    if (
      value.comments != null ||
      value.mention != null ||
      Object.keys(value).some(key => key.startsWith('comment-'))
    )
      throw unavailableTransfer();
    // Attachment footnotes are not storage references in their own right.
    // The corresponding block, its name and all its bytes must travel too.
    if (value.type === 'attachment' && 'blobId' in value) {
      const key = value.blobId;
      if (
        typeof key !== 'string' ||
        !page.files.has(key) ||
        !attachments.has(key) ||
        (value.fileName !== undefined &&
          (typeof value.fileName !== 'string' ||
            !attachments.get(key)?.has(value.fileName)))
      )
        throw unavailableTransfer();
    }
    if (
      object(value.footnote) &&
      object(value.footnote.reference) &&
      value.footnote.reference.type === 'attachment' &&
      !('blobId' in value.footnote.reference)
    )
      throw unavailableTransfer();
    for (const field of Object.values(value)) visit(field);
  };
  for (const block of page.blocks.values()) {
    delete block.props['meta:createdBy'];
    delete block.props['meta:updatedBy'];
    visit(block.props);
  }
}
