import type { Framework } from '@toeverything/infra';

import { DesktopApiService } from '../desktop-api';
import { WorkspaceListService } from '../workspace/services/list';
import { WorkspaceRepositoryService } from '../workspace/services/repo';
import { RemovedNotesService } from './service';
import { UnstoredNotesService } from './unstored';

export { RemovedNotesNotice, UnstoredNotesNotice } from './notice';

export function configureRemovedNotesModule(framework: Framework) {
  framework.service(RemovedNotesService, [
    WorkspaceRepositoryService,
    WorkspaceListService,
  ]);
  framework.service(
    UnstoredNotesService,
    f =>
      new UnstoredNotesService(
        f.get(RemovedNotesService),
        f.getOptional(DesktopApiService)
      )
  );
}
