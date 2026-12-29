import type { AccessContext } from './access-session';
import { anchorsAPI } from './anchors';
import { attachmentsAPI } from './attachments';
import { backlinksAPI } from './backlinks';
import { blockActionsAPI } from './block-actions';
import { canvasAPI } from './canvas';
import { clipboardTransferAPI } from './clipboard-transfer';
import type { ConfirmChange } from './confirmed-change';
import { contextMenus } from './context-menus';
import type { Contributions } from './contributions';
import { documentCatalog } from './doc-catalog';
import type { DataContext } from './doc-handle';
import { metadataAPI } from './doc-metadata';
import { docsAPI, workspacesAPI } from './docs-api';
import { editorPreferencesAPI } from './editor-preferences';
import { PluginError } from './errors';
import { findAPI } from './find-in-page';
import { inlineObjectsAPI } from './inline-objects';
import type { Lifetime } from './lifetime';
import { nativeEmbedsAPI } from './native-embeds';
import { nativeTransferAPI } from './native-transfer';
import { noteAppearanceAPI } from './note-appearance';
import { organisationAPI } from './organisation';
import { outlineAPI } from './outline';
import { pdfAPI } from './pdf';
import type { Options } from './plugin';
import { propertyLayout } from './property-layout';
import { richTablesAPI } from './rich-tables';
import { storageArchives } from './storage-archives';
import { uploadReceipts } from './storage-archives-receipts';
import { structuredRecords } from './structured-records';
import { templateDefaultsAPI } from './template-defaults';
import { templatesAPI } from './templates';
import { typedPropertiesAPI } from './typed-properties';
import { workbenchLayoutAPI } from './workbench-layout';
import {
  workbenchNavigationAPI,
  workbenchOperation,
} from './workbench-navigation';
import type { WorkspaceBinding } from './workspace';
import { workspaceStorage } from './workspace-storage';

/** Its colon keeps it apart from plugins: the user has confirmed the edit. */
export const reviewedOrigin = 'affine-ext:ai';

export function dataAPI(
  binding: WorkspaceBinding,
  id: string,
  lifetime: Lifetime,
  check: (cap?: string) => void,
  writer: boolean,
  mayWrite: () => boolean,
  watchGrants: DataContext['watchGrants'],
  collaboration: AccessContext,
  contributions?: Contributions,
  confirm?: ConfirmChange,
  nativeSave?: Options['nativeSave']
) {
  const context: DataContext = {
    binding,
    id,
    lifetime,
    check,
    writer,
    mayWrite,
    writeGrant: () =>
      collaboration.host.grants.signal(collaboration.entry, 'workspace.write'),
    watchGrants,
    contributions,
    authorizations: new WeakMap(),
    writers: new WeakMap(),
    files: new WeakMap(),
  };
  const workbenchRequests = workbenchOperation(context, collaboration);
  const { tabMenuSnapshot, ...layouts } = workbenchLayoutAPI(
    collaboration,
    confirm
  );
  const { docs: metadata, tags, properties } = metadataAPI(context);
  const docs = {
    ...docsAPI(context),
    ...metadata,
    catalog: documentCatalog(collaboration),
  };

  return {
    docs,
    tags,
    outline: outlineAPI(collaboration),
    backlinks: backlinksAPI(collaboration),
    find: findAPI(context, collaboration, docs.get, confirm),
    inline: inlineObjectsAPI(context, collaboration, docs.get, confirm),
    clipboardTransfer: clipboardTransferAPI(
      context,
      collaboration,
      docs.get,
      confirm
    ),
    transfer: nativeTransferAPI(
      context,
      collaboration,
      docs.get,
      confirm,
      nativeSave
    ),
    pdf: pdfAPI(context, collaboration, docs.get),
    attachments: attachmentsAPI(collaboration),
    blockActions: blockActionsAPI(context, collaboration, docs.get, confirm),
    tables: richTablesAPI(context, collaboration, docs.get),
    anchors: anchorsAPI(context, collaboration, docs.get),
    nativeEmbeds: nativeEmbedsAPI(context, collaboration, docs.get, confirm),
    appearance: {
      ...noteAppearanceAPI(context, collaboration),
      ...editorPreferencesAPI(context, collaboration, confirm),
    },
    properties: {
      ...properties,
      ...propertyLayout(context, collaboration),
      ...typedPropertiesAPI(context, collaboration),
    },
    /** Handles that can never write, and do not wait to find out. */
    reads: docsAPI({
      ...context,
      writer: false,
      mayWrite: () => false,
      authorizations: new WeakMap(),
      writers: new WeakMap(),
    }),
    /** For edits that the user reviews. The rights are still the plugin's. */
    reviewed: {
      ...context,
      id: reviewedOrigin,
      authorizations: new WeakMap(),
      writers: new WeakMap(),
    } as DataContext,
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
      contributions,
      { ...collaboration, confirm }
    ),
    workspaces: workspacesAPI(context, collaboration),
    workbenchRequests,
    menuRegistration: contextMenus(context, collaboration, tabMenuSnapshot),
    workbench: {
      ...workbenchNavigationAPI(workbenchRequests),
      ...layouts,
    },
    templates: {
      ...templatesAPI(context, collaboration),
      ...templateDefaultsAPI(context, collaboration, confirm),
    },
    ...organisationAPI(context, collaboration),
    records: structuredRecords(context, collaboration, confirm, nativeSave),
    storage: workspaceStorage(context, docs.get, uploadReceipts(collaboration)),
    // Hold private adapters. A mutable consumer object must not intercept
    // file contents or replace the reviewed restore implementation.
    archiveAPI: (device: Parameters<typeof storageArchives>[3]['device']) =>
      storageArchives(
        context,
        collaboration,
        docs.get,
        {
          ...workspaceStorage(context, docs.get, uploadReceipts(collaboration)),
          device,
        },
        confirm,
        nativeSave
      ),
  };
}
