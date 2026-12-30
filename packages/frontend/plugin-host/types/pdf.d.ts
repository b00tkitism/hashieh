import type { AttachmentBlockModel } from '@blocksuite/affine/model';

/** Private boundary between the native PDF viewer and the host. */
export type PDFConnection = {
  kind: 'viewer' | 'embedded';
  model: AttachmentBlockModel;
  blobId: string;
  root: HTMLElement;
  pages: readonly { width: number; height: number }[];
  viewport: () => HTMLElement | null;
  go: (index: number) => void;
};
