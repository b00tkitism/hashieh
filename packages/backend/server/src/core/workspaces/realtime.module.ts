import { Module } from '@nestjs/common';

import { DocStorageModule } from '../doc';
import { ExtensionCoreModule } from '../extensions';
import { PermissionModule } from '../permission';
import { QuotaServiceModule } from '../quota';
import { DocGrantsService } from './doc-grants';
import {
  DocGrantsRealtimeProvider,
  DocShareRealtimeProvider,
  DocTrashRealtimeProvider,
} from './doc-realtime';
import { DocumentAccessRealtimeProvider } from './document-access-realtime';
import { PageHistoryRealtimeProvider } from './history-realtime';
import { WorkspaceInvitationLinks } from './invitation-links';
import { DocPublicLinkRealtimeProvider } from './public-link-realtime';
import {
  WorkspaceAccessRealtimeProvider,
  WorkspaceConfigRealtimeProvider,
  WorkspaceMembersRealtimeProvider,
} from './realtime';

@Module({
  imports: [
    DocStorageModule,
    PermissionModule,
    QuotaServiceModule,
    ExtensionCoreModule,
  ],
  providers: [
    DocGrantsService,
    WorkspaceInvitationLinks,
    WorkspaceAccessRealtimeProvider,
    WorkspaceConfigRealtimeProvider,
    WorkspaceMembersRealtimeProvider,
    DocumentAccessRealtimeProvider,
    PageHistoryRealtimeProvider,
    DocPublicLinkRealtimeProvider,
    DocShareRealtimeProvider,
    DocTrashRealtimeProvider,
    DocGrantsRealtimeProvider,
  ],
  exports: [DocGrantsService, WorkspaceInvitationLinks],
})
export class WorkspaceRealtimeModule {}
