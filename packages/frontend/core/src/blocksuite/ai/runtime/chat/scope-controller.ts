import type { ReactiveController, ReactiveControllerHost } from 'lit';
import type { Subscription } from 'rxjs';

import { AIAppEvents } from '../../provider/ai-app-events';
import {
  getAIRequestService,
  getAIRequestWorkspaceId,
  hasAIRequestService,
  watchAIRequestService,
} from '../request/provider';
import type { AIRequestService } from '../request/service';

export type AIChatRequestScope = {
  readonly request: AIRequestService;
  readonly accountId: string | null;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
};

export class AIChatScopeController implements ReactiveController {
  private connected = false;
  private accountSubscription?: Subscription;
  private unwatchRequest?: () => void;
  private current?: {
    scope: AIChatRequestScope;
    controller: AbortController;
    provider: AIRequestService;
    workspaceId: string | undefined;
    identity: readonly unknown[];
  };

  constructor(
    host: ReactiveControllerHost,
    private readonly identity: () => readonly unknown[] | undefined,
    private readonly onChange: (scope: AIChatRequestScope | undefined) => void
  ) {
    host.addController(this);
  }

  hostConnected() {
    if (this.connected) return;
    this.unwatchRequest = watchAIRequestService(() => this.refresh());
    this.accountSubscription = AIAppEvents.userInfo.subscribe(() =>
      this.refresh()
    );
    this.connected = true;
    this.refresh();
  }

  hostDisconnected() {
    this.connected = false;
    this.unwatchRequest?.();
    this.unwatchRequest = undefined;
    this.accountSubscription?.unsubscribe();
    this.accountSubscription = undefined;
    this.refresh();
  }

  hostUpdate() {
    this.refresh();
  }

  capture() {
    this.refresh();
    return this.current?.scope;
  }

  refresh() {
    const identity = this.connected ? this.identity() : undefined;
    const provider =
      identity && hasAIRequestService() ? getAIRequestService() : undefined;
    const accountId = AIAppEvents.userInfo.value?.id ?? null;
    const workspaceId = getAIRequestWorkspaceId();
    const previous = this.current;
    if (
      provider &&
      identity &&
      previous &&
      previous.provider === provider &&
      previous.scope.accountId === accountId &&
      previous.workspaceId === workspaceId &&
      previous.identity.length === identity.length &&
      previous.identity.every((value, index) => value === identity[index])
    )
      return;
    if (!provider && !previous) return;
    let next: typeof this.current;
    if (provider && identity) {
      const controller = new AbortController();
      const scope: AIChatRequestScope = {
        request: provider.createScopedService(),
        accountId,
        signal: controller.signal,
        isCurrent: () => !controller.signal.aborted && this.capture() === scope,
      };
      next = { scope, controller, provider, workspaceId, identity };
    }
    this.current = next;
    previous?.controller.abort();
    if (this.current === next) this.onChange(next?.scope);
  }
}
