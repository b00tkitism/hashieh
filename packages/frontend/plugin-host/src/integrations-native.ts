import type { WorkspaceDialogService } from '../../core/src/modules/dialogs';
import type { ReadwiseStore } from '../../core/src/modules/integration/store/readwise';
import type { ReadwiseReview } from '../../core/src/modules/integration/type';
import { denied, unavailable } from './access-session';
import { PluginError } from './errors';
import { abortable } from './lifetime';

/** All provider interaction stays inside the native app. The callback
 * carries only the authorization decision, never highlight contents. */
export function createReadwiseAdapter(
  store: ReadwiseStore,
  dialogs: WorkspaceDialogService,
  mobile: boolean,
  available: () => boolean,
  uncover: () => void
) {
  function check() {
    if (mobile) throw unavailable();
    if (dialogs.dialogs$.value.length || !available())
      throw new PluginError('busy', 'Close the current dialog first');
  }
  return {
    mobile,
    check,
    capture: (workspace: string, account: string | null) =>
      store.connection(workspace, account),
    async open(
      input: Omit<ReadwiseReview, 'mounted'>
    ): Promise<'completed' | 'cancelled'> {
      check();
      uncover();
      check();
      input.signal.throwIfAborted();
      if (!input.active()) throw denied();
      const done = Promise.withResolvers<'completed' | 'cancelled'>();
      const timer = setTimeout(() => done.reject(unavailable()), 10000);
      let id: string | undefined;
      try {
        id = dialogs.open(
          'readwise-import',
          { review: { ...input, mounted: () => clearTimeout(timer) } },
          result => {
            if (result === 'unavailable') done.reject(unavailable());
            else done.resolve(result ?? 'cancelled');
          }
        );
        return await abortable(input.signal, done.promise);
      } finally {
        clearTimeout(timer);
        if (id && dialogs.dialogs$.value.some(entry => entry.id === id))
          dialogs.close(id);
      }
    },
  };
}

export type ReadwiseAdapter = ReturnType<typeof createReadwiseAdapter>;
