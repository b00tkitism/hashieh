// The app's graph with real notes and storage, for documents-fixture.mjs.
export {
  IndexedDBDocStorage,
  IndexedDBDocSyncStorage,
} from '../../../common/nbstore/src/impls/idb';
export { StoreClient } from '../../../common/nbstore/src/worker/client';
export { StoreConsumer } from '../../../common/nbstore/src/worker/store';
export { DefaultServerService } from '../../core/src/modules/cloud/services/default-server';
export { WorkspaceServerService } from '../../core/src/modules/cloud/services/workspace-server';
export { CollectionStore } from '../../core/src/modules/collection/stores/collection';
export { WorkspaceDBService } from '../../core/src/modules/db/services/db';
export { WorkspaceDialogService } from '../../core/src/modules/dialogs';
export { DocsService } from '../../core/src/modules/doc';
export { EditorSettingService } from '../../core/src/modules/editor-setting';
export { ExplorerIconService } from '../../core/src/modules/explorer-icon/services/explorer-icon';
export { FavoriteService } from '../../core/src/modules/favorite/services/favorite';
export {
  reviewBudget,
  reviewPage,
} from '../../core/src/modules/integration/entities/readwise-page';
export { prepareReadwiseReview } from '../../core/src/modules/integration/entities/readwise-review';
export { CalendarStore } from '../../core/src/modules/integration/store/calendar';
export { IntegrationRefStore } from '../../core/src/modules/integration/store/integration-ref';
export { ReadwiseStore } from '../../core/src/modules/integration/store/readwise';
export { JournalService } from '../../core/src/modules/journal/services/journal';
export { OrganizeService } from '../../core/src/modules/organize';
export { TemplateDocService } from '../../core/src/modules/template-doc';
export { WorkbenchService } from '../../core/src/modules/workbench';
export { getAFFiNEWorkspaceSchema } from '../../core/src/modules/workspace/global-schema';
export { workspaceMetadataKey } from '../../core/src/modules/workspace/metadata';
export { WorkspaceRepositoryService } from '../../core/src/modules/workspace/services/repo';
export { WorkspaceService } from '../../core/src/modules/workspace/services/workspace';
export { WorkspacesService } from '../../core/src/modules/workspace/services/workspaces';
export { displayedChatRow } from '../src/ai-conversation-state';
export { prepareAIEdit } from '../src/ai-edits';
export { aiInterfaceItems, selectAIInterface } from '../src/ai-interface';
export { observeAllDocs } from '../src/all-docs';
export { allDocsActions, projectAllDocs } from '../src/all-docs-projection';
export { attachmentItems } from '../src/attachment-actions';
export {
  mountAttachmentPreview,
  previewMounted,
} from '../src/attachment-preview';
export { blockAdapters } from '../src/block-adapters';
export { canvasActions } from '../src/canvas-actions';
export { canvasTools } from '../src/canvas-native';
export { presentedFrame, trackPresentation } from '../src/canvas-tool-state';
export { completionMatcher } from '../src/completion';
export { contextMenuItems } from '../src/context-menus';
export { Contributions } from '../src/contributions';
export { exportNote, markdownReader, readContent } from '../src/convert';
export { documentServices } from '../src/core-documents';
export { organisationServices } from '../src/core-organisation';
export { coreUserData, userDataServices } from '../src/core-user-data';
export { databaseAccess } from '../src/database-access';
export { databaseActionItems } from '../src/database-actions';
export { databaseExtensions } from '../src/database-views';
export { createDesktopBackupAdapter } from '../src/desktop-backup-adapter';
export { observeDocumentHeader } from '../src/document-header';
export { ownsField, replaceable, replaceField } from '../src/editing-fields';
export { editingSource } from '../src/editing-rules';
export { editingSession } from '../src/editing-session';
export { Host } from '../src/host';
export { createReadwiseAdapter } from '../src/integrations-native';
export { connectWorkspaces } from '../src/known-workspaces';
export { Lifetime } from '../src/lifetime';
export { mobileActions } from '../src/mobile-actions';
export { MountPoint } from '../src/mount';
export { BlockExtraViews } from '../src/native-block-extras-ui';
export { createNativeCommandAdapter } from '../src/native-command-adapter';
export { createPreviewAdapter } from '../src/native-preview-adapter';
export { bindNavigation } from '../src/navigation';
export { registerPDF } from '../src/pdf-viewers';
export { markdownView } from '../src/render-markdown';
export { settingsSections } from '../src/settings-navigation';
export { modules } from '../src/shared';
export { sidebarRegistry } from '../src/sidebar-tree';
export {
  convertBlockData,
  removeBlockData,
  snapshotMiddleware,
} from '../src/snapshot';
export { blockRevision } from '../src/targets';
export { createLayoutAdapter } from '../src/workbench-layout-native';
export { createWorkbenchAdapter } from '../src/workbench-navigation-native';
export { workspacePolicyAdapter } from '../src/workspace-extension-adapter';
export { WorkspacePolicyGate } from '../src/workspace-extension-policy';
export { createWorkspaceLifecycleAdapter } from '../src/workspace-lifecycle-adapter';
export * from './core-services';
export {
  convertToDatabase,
  DatabaseBlockDataSource,
} from '@blocksuite/affine/blocks/database';
export { TableDataManager } from '@blocksuite/affine/blocks/table';
export { ClipboardAdapter } from '@blocksuite/affine/shared/adapters';
export {
  BlockSchemaExtension,
  defineBlockSchema,
} from '@blocksuite/affine/store';
export { signal as appSignal } from '@preact/signals-core';
export { LiveData } from '@toeverything/infra';
export { OpClient, OpConsumer } from '@toeverything/infra/op';
