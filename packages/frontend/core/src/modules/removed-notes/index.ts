import type { Framework } from '@toeverything/infra';

import { NbstoreService } from '../storage';
import { WorkspaceRepositoryService } from '../workspace/services/repo';
import { RemovedNotesService } from './service';

export { RemovedNotesNotice } from './notice';

export function configureRemovedNotesModule(framework: Framework) {
  framework.service(RemovedNotesService, [
    NbstoreService,
    WorkspaceRepositoryService,
  ]);
}
