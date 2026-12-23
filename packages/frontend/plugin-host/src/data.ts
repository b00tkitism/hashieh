import { canvasAPI } from './canvas';
import type { Contributions } from './contributions';
import type { DataContext } from './doc-handle';
import { docsAPI, workspacesAPI } from './docs-api';
import { PluginError } from './errors';
import type { Lifetime } from './lifetime';
import type { WorkspaceBinding } from './workspace';
import { workspaceStorage } from './workspace-storage';

export function dataAPI(
  binding: WorkspaceBinding,
  id: string,
  lifetime: Lifetime,
  check: (cap?: string) => void,
  writer: boolean,
  mayWrite: () => boolean,
  contributions?: Contributions
) {
  const context: DataContext = {
    binding,
    id,
    lifetime,
    check,
    writer,
    mayWrite,
    contributions,
    authorizations: new WeakMap(),
    writers: new WeakMap(),
  };
  const docs = docsAPI(context);

  return {
    docs,
    canvas: canvasAPI(
      binding,
      lifetime,
      (handle, doc, transaction) => {
        const authorize = context.authorizations.get(handle);
        if (!authorize) {
          throw new PluginError(
            'invalid',
            'Expected a document from this plugin'
          );
        }
        authorize(doc, transaction);
      },
      check
    ),
    workspaces: workspacesAPI(context),
    storage: workspaceStorage(context, docs.get),
  };
}
