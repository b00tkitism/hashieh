import type { ActionEventType } from '../provider';
import { getAIRequestService, hasAIRequestService } from '../runtime/request';

export function reportResponse(event: ActionEventType, host?: unknown) {
  if (hasAIRequestService()) {
    getAIRequestService().reportLastAction(event, host);
  }
}
