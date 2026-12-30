import { getWorkerUrl } from '@affine/env/worker';

export function createIsolatedWorker() {
  return new Worker(getWorkerUrl('isolated-program'));
}
