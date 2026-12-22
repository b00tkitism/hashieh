import { toast } from '@affine/component';
import { toggleGeneralAIOnboarding } from '@affine/core/components/affine/ai-onboarding/apis';
import type { AIDraftService } from '@affine/core/modules/ai-button';
import type { AuthAccountInfo, AuthService } from '@affine/core/modules/cloud';
import type { GlobalDialogService } from '@affine/core/modules/dialogs';
import { I18n } from '@affine/i18n';

import type { AIRequestService } from '../runtime/request';
import {
  getAIRequestService,
  hasAIRequestService,
  setAIRequestService,
} from '../runtime/request';
import { AIAppEvents } from './ai-app-events';
import { AIProvider } from './ai-provider';
import { bindPendingChatRequests } from './pending-chat-requests';
import { setupTracker } from './tracker';

function toAIUserInfo(account: AuthAccountInfo | null) {
  if (!account) return null;
  return {
    avatarUrl: account.avatar ?? '',
    email: account.email ?? '',
    id: account.id,
    name: account.label,
  };
}

export function setupAIProvider(
  requestService: AIRequestService,
  globalDialogService: GlobalDialogService,
  authService: AuthService,
  workspaceId: string,
  drafts: AIDraftService
) {
  setAIRequestService(requestService, workspaceId);

  AIProvider.provide('userInfo', () => {
    return toAIUserInfo(authService.session.account$.value);
  });

  const accountSubscription = authService.session.account$.subscribe(
    account => {
      AIAppEvents.userInfo.next(toAIUserInfo(account));
    }
  );

  AIProvider.provide('photoEngine', {
    async searchImages(options): Promise<string[]> {
      let url = '/api/copilot/unsplash/photos';
      if (options.query) {
        url += `?query=${encodeURIComponent(options.query)}`;
      }
      const result: {
        results?: {
          urls: {
            regular: string;
          };
        }[];
      } = await fetch(url.toString()).then((res: Response) => res.json());
      if (!result.results) return [];
      return result.results.map(r => {
        const url = new URL(r.urls.regular);
        url.searchParams.set('fit', 'crop');
        url.searchParams.set('crop', 'edges');
        url.searchParams.set('dpr', (window.devicePixelRatio ?? 2).toString());
        url.searchParams.set('w', `${options.width}`);
        url.searchParams.set('h', `${options.height}`);
        return url.toString();
      });
    },
  });

  AIProvider.provide('onboarding', toggleGeneralAIOnboarding);

  const disposeRequestLoginHandler = AIAppEvents.requestLogin.subscribe(() => {
    globalDialogService.open('sign-in', {});
  });

  const trackerDisposer = setupTracker(requestService);
  const disposePendingRequests = bindPendingChatRequests(
    drafts,
    workspaceId,
    requestService,
    failure => {
      toast(
        failure === 'unsaved'
          ? I18n['com.affine.ai.chat-panel.pending-save-failed']()
          : I18n['com.affine.ai.chat-panel.pending-refused']()
      );
    }
  );

  return () => {
    disposePendingRequests();
    if (hasAIRequestService() && getAIRequestService() === requestService) {
      setAIRequestService(null);
    }
    trackerDisposer();
    disposeRequestLoginHandler.unsubscribe();
    accountSubscription.unsubscribe();
  };
}
