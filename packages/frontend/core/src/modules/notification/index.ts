export { NotificationCountService } from './services/count';
export { NotificationListService } from './services/list';
export { NotificationService } from './services/notification';
export { RecordNoticeService } from './services/record-notices';
export type { Notification, NotificationBody } from './stores/notification';
export { NotificationType } from './stores/notification';

import type { Framework } from '@toeverything/infra';

import {
  AuthService,
  GraphQLService,
  ServerRealtimeService,
  ServerScope,
  ServerService,
} from '../cloud';
import { GlobalSessionState } from '../storage';
import { NotificationCountService } from './services/count';
import { NotificationListService } from './services/list';
import { NotificationService } from './services/notification';
import { RecordNoticeService } from './services/record-notices';
import { NotificationStore } from './stores/notification';

export function configureNotificationModule(framework: Framework) {
  framework
    .scope(ServerScope)
    .service(NotificationService, [NotificationStore])
    .service(RecordNoticeService, [AuthService, ServerRealtimeService])
    .service(NotificationCountService, [
      NotificationStore,
      AuthService,
      ServerRealtimeService,
    ])
    .service(NotificationListService, [
      NotificationStore,
      NotificationCountService,
    ])
    .store(NotificationStore, [
      GraphQLService,
      ServerService,
      GlobalSessionState,
    ]);
}
