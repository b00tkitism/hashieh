import { getWorkerUrl } from '@affine/env/worker';

export function createClipboardWorker() {
  return new Worker(getWorkerUrl('clipboard-snapshot'));
}
