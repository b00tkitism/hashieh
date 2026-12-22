import { toast } from '@affine/component';
import { DRAFT_SOURCE_LIMITS } from '@affine/core/modules/ai-button/services/ai-draft-context';

import type { ChatChip } from './type';

const MAX_ATTACHMENT_SIZE = DRAFT_SOURCE_LIMITS.fileBytes;

export interface AttachmentHandlers {
  addImages: (images: File[]) => void;
  addChip: (chip: ChatChip, silent?: boolean) => Promise<void>;
}

export async function addFilesToChat(
  files: File[],
  { addImages, addChip }: AttachmentHandlers
): Promise<void> {
  if (!files.length) return;

  const images = files.filter(file => file.type.startsWith('image/'));
  if (images.length > 0) {
    addImages(images);
  }

  const others = files.filter(file => !file.type.startsWith('image/'));
  await Promise.all(
    others.map(async file => {
      if (file.size > MAX_ATTACHMENT_SIZE) {
        toast(`${file.name} is too large, please upload a file less than 50MB`);
        return;
      }
      await addChip({
        file,
        state: 'finished',
      });
    })
  );
}
