import { AttachmentViewer } from '@affine/core/blocksuite/attachment-viewer';
import type { AttachmentBlockModel } from '@blocksuite/affine/model';
import { useMemo } from 'react';

import { useEditor } from '../utils';

export type AttachmentPreviewModalProps = {
  docId: string;
  blockId: string;
  previewRequestId?: string;
};

export const AttachmentPreviewPeekView = ({
  docId,
  blockId,
  previewRequestId,
}: AttachmentPreviewModalProps) => {
  const { doc } = useEditor(docId);
  const blocksuiteDoc = doc?.blockSuiteDoc;
  const model = useMemo(
    () => blocksuiteDoc?.getModelById<AttachmentBlockModel>(blockId) ?? null,
    [blockId, blocksuiteDoc]
  );

  if (model?.flavour === 'affine:attachment') {
    return (
      <AttachmentViewer model={model} previewRequestId={previewRequestId} />
    );
  }

  return null;
};
