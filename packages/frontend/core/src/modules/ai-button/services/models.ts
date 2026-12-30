import { getCopilotRouteOptionsQuery } from '@affine/graphql';
import { batch, signal } from '@preact/signals-core';
import { Service } from '@toeverything/infra';

import type {
  GraphQLService,
  ServerService,
  SubscriptionService,
} from '../../cloud';
import type { GlobalStateService } from '../../storage';

const ROUTE_TARGET_KEY = 'AIManagedRouteTarget';

export interface AIModel {
  id: string;
  name: string;
  category: string;
  version: string;
  available: boolean;
}

export class AIModelService extends Service {
  readonly modelId = signal<string | undefined>(undefined);
  readonly models = signal<AIModel[]>([]);
  readonly loadState = signal<'idle' | 'loading' | 'ready' | 'error'>('idle');

  private workspaceId: string | undefined;
  private routeId: string | undefined;
  private requestId = 0;
  private requestController?: AbortController;
  private disposed = false;
  private accountId: string | null;

  constructor(
    private readonly globalStateService: GlobalStateService,
    private readonly gqlService: GraphQLService,
    subscriptionService: SubscriptionService,
    private readonly serverService: ServerService
  ) {
    super();
    this.accountId = serverService.server.account$.value?.id ?? null;
    const subscription = subscriptionService.subscription.ai$.subscribe(() =>
      this.revalidate()
    );
    const accountSubscription = serverService.server.account$.subscribe(
      account => {
        const accountId = account?.id ?? null;
        if (accountId === this.accountId) return;
        this.accountId = accountId;
        this.revalidate();
      }
    );
    this.disposables.push(() => subscription.unsubscribe());
    this.disposables.push(() => accountSubscription.unsubscribe());
  }

  setScope(workspaceId: string, routeId: string) {
    if (this.disposed) return;
    if (
      workspaceId === this.workspaceId &&
      routeId === this.routeId &&
      this.loadState.value !== 'error'
    )
      return;
    this.workspaceId = workspaceId;
    this.routeId = routeId;
    this.revalidate();
  }

  captureScope() {
    const requestId = this.requestId;
    const accountId = this.accountId;
    return () =>
      !this.disposed &&
      requestId === this.requestId &&
      accountId === (this.serverService.server.account$.value?.id ?? null);
  }

  revalidate() {
    if (this.disposed || !this.workspaceId || !this.routeId) return;
    this.load(this.workspaceId, this.routeId).catch(() => {
      if (!this.disposed) console.warn('AI model options could not be loaded.');
    });
  }

  override dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.requestId++;
    const controller = this.requestController;
    this.requestController = undefined;
    super.dispose();
    batch(() => {
      this.models.value = [];
      this.modelId.value = undefined;
      this.loadState.value = 'idle';
    });
    controller?.abort();
  }

  resetModel() {
    this.setModel(undefined);
  }

  getModel(workspaceId: string, routeId: string) {
    if (
      this.disposed ||
      !this.accountId ||
      this.accountId !== this.serverService.server.account$.value?.id
    )
      return undefined;
    return this.globalStateService.globalState.get<string>(
      this.storageKey(workspaceId, routeId)
    );
  }

  setModel(modelId: string | undefined) {
    if (
      this.disposed ||
      !this.workspaceId ||
      !this.routeId ||
      !this.accountId ||
      this.accountId !== this.serverService.server.account$.value?.id
    )
      return;
    if (
      modelId &&
      !this.models.value.find(model => model.id === modelId)?.available
    ) {
      return;
    }
    this.modelId.value = modelId;
    this.globalStateService.globalState.set(
      this.storageKey(this.workspaceId, this.routeId),
      modelId
    );
  }

  private async load(workspaceId: string, routeId: string) {
    const requestId = ++this.requestId;
    const previous = this.requestController;
    const controller = new AbortController();
    this.requestController = controller;
    const isCurrent = this.captureScope();
    previous?.abort();
    if (!isCurrent()) return;
    batch(() => {
      this.models.value = [];
      this.modelId.value = undefined;
      this.loadState.value = this.accountId ? 'loading' : 'idle';
    });
    try {
      if (!isCurrent() || !this.accountId) return;
      const result = await this.gqlService.gql({
        query: getCopilotRouteOptionsQuery,
        variables: { promptName: routeId },
        signal: controller.signal,
      });
      if (!isCurrent() || controller.signal.aborted) return;
      const options = result.currentUser?.copilot?.routeOptions;
      if (!options) {
        this.loadState.value = 'ready';
        return;
      }
      const models = options.choices.map(choice => {
        const displayName = choice.displayName.trim();
        const match = displayName.match(/^([^\s-]+)[\s-]+(.*)$/);
        const category = match ? match[1] : displayName;
        const version = match ? match[2].trim() : '';
        return {
          id: choice.id,
          name: choice.displayName,
          category,
          version,
          available: choice.available,
        };
      });
      const selected = this.globalStateService.globalState.get<string>(
        this.storageKey(workspaceId, routeId)
      );
      const selectedAvailable = models.some(
        model => model.id === selected && model.available
      );
      if (!isCurrent()) return;
      batch(() => {
        this.models.value = models;
        this.modelId.value = selectedAvailable ? selected : undefined;
        this.loadState.value = 'ready';
      });
      if (isCurrent() && selected && !selectedAvailable) {
        this.globalStateService.globalState.set(
          this.storageKey(workspaceId, routeId),
          undefined
        );
      }
    } catch {
      if (isCurrent() && !controller.signal.aborted) {
        this.loadState.value = 'error';
        console.warn('AI model options could not be loaded.');
      }
    } finally {
      if (requestId === this.requestId) this.requestController = undefined;
    }
  }

  private storageKey(workspaceId: string, routeId: string) {
    const { server } = this.serverService;
    return `${ROUTE_TARGET_KEY}:v2:${JSON.stringify([server.baseUrl, server.id, this.accountId, workspaceId, routeId])}`;
  }
}
