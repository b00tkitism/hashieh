import { canvasAPI } from './canvas';
import type { Contributions } from './contributions';
import type { DataContext } from './doc-handle';
import { metadataAPI } from './doc-metadata';
import { docsAPI, workspacesAPI } from './docs-api';
import { PluginError } from './errors';
import type { Lifetime } from './lifetime';
import { organisationAPI } from './organisation';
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
    files: new Map(),
  };
  const { docs: metadata, tags, properties } = metadataAPI(context);
  const docs = { ...docsAPI(context), ...metadata };

  return {
    docs,
    tags,
    properties,
    /** Handles that can never write, and do not wait to find out. */
    reads: docsAPI({
      ...context,
      writer: false,
      mayWrite: () => false,
      authorizations: new WeakMap(),
      writers: new WeakMap(),
    }),
    canvas: canvasAPI(
      binding,
      id,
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
      check,
      contributions
    ),
    workspaces: workspacesAPI(context),
    ...organisationAPI(context),
    storage: workspaceStorage(context, docs.get),
  };
}
