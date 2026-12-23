import { BehaviorSubject } from 'rxjs';

import {
  getAIRequestService,
  getAIRequestWorkspaceId,
  hasAIRequestService,
  watchAIRequestService,
} from '../runtime/request/provider';
import type { AIChatParams, AIUserInfo } from './ai-provider';

export type AIChatEventScope = {
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
};

type PendingRequest<Request> = {
  request: Request;
  host: ReturnType<typeof captureHost>;
  destination?: { workspaceId: string; docId: string };
  transferred: boolean;
  scope: AIChatEventScope;
  settle: (received: boolean) => void;
  dispose: () => void;
};

function captureHost(host: AIChatParams['host'], isPage = false) {
  const store = host.store;
  const docId = store?.id;
  const workspace = store?.workspace;
  const workspaceId = workspace?.id;
  return {
    docId,
    workspaceId,
    isCurrent: () =>
      (isPage || host.isConnected !== false) &&
      host.store === store &&
      store?.id === docId &&
      store?.workspace === workspace &&
      workspace?.id === workspaceId,
  };
}

function copyRequest<Request extends AIChatParams>(value: Request): Request {
  const context = value.context;
  return {
    ...value,
    context: context
      ? {
          ...context,
          ...(context.images ? { images: [...context.images] } : {}),
          ...(context.docs ? { docs: [...context.docs] } : {}),
          ...(context.attachments
            ? {
                attachments: context.attachments.map(attachment => ({
                  ...attachment,
                })),
              }
            : {}),
        }
      : context,
  };
}

export class AIChatRequestChannel<
  Request extends AIChatParams,
> extends BehaviorSubject<Request | null> {
  private current?: PendingRequest<Request>;
  private readonly receipts = new WeakMap<Request, Promise<boolean>>();
  private revision = 0;
  private stopping = false;

  constructor(
    private readonly account: BehaviorSubject<AIUserInfo | null>,
    private readonly beforePublish?: () => void
  ) {
    super(null);
  }

  override next(value: Request | null) {
    this.publish(value);
  }

  /** Returns the published copy, or undefined if the source is unavailable. */
  publish(value: Request | null): Readonly<Request> | undefined {
    const pending = this.begin(value);
    if (!pending) return;
    super.next(pending.request);
    return pending.request;
  }

  prepare(value: Request) {
    const pending = this.begin(value);
    if (!pending) return;
    super.next(null);
    if (this.current !== pending || !pending.scope.isCurrent()) {
      this.cancel(pending.scope);
      return;
    }
    return {
      ...pending.scope,
      request: pending.request as Readonly<Request>,
      cancel: () => this.cancel(pending.scope),
    };
  }

  private begin(value: Request | null) {
    if (this.isStopped || this.stopping) return;
    const accountId = this.account.value?.id ?? null;
    const provider = hasAIRequestService() ? getAIRequestService() : null;
    const workspaceId = getAIRequestWorkspaceId();
    const request = value
      ? copyRequest({
          ...value,
          pendingRequest: Object.freeze({
            id: crypto.randomUUID(),
            createdAt: Date.now(),
          }),
        })
      : null;
    const host = request
      ? captureHost(request.host, request.isPage)
      : undefined;
    if (
      host &&
      (!host.isCurrent() ||
        (workspaceId && host.workspaceId && workspaceId !== host.workspaceId))
    )
      return;
    const revision = ++this.revision;
    const previous = this.current;
    this.current = undefined;
    previous?.dispose();
    if (revision !== this.revision) return;
    if (!request || !host) {
      super.next(null);
      return;
    }
    this.beforePublish?.();
    if (revision !== this.revision) return;
    const expires = performance.now() + 30_000;
    const controller = new AbortController();
    const cleanups: (() => void)[] = [];
    const receipt = Promise.withResolvers<boolean>();
    this.receipts.set(request, receipt.promise);
    const pending: PendingRequest<Request> = {
      request,
      host,
      settle: receipt.resolve,
      transferred: false,
      scope: {
        signal: controller.signal,
        isCurrent: () =>
          this.current === pending &&
          !controller.signal.aborted &&
          performance.now() < expires &&
          (this.account.value?.id ?? null) === accountId &&
          (hasAIRequestService() ? getAIRequestService() : null) === provider &&
          getAIRequestWorkspaceId() === workspaceId &&
          (!workspaceId ||
            !pending.host.workspaceId ||
            workspaceId === pending.host.workspaceId) &&
          (!!pending.destination || pending.host.isCurrent()),
      },
      dispose: () => {
        for (const cleanup of cleanups.splice(0)) cleanup();
        receipt.resolve(false);
        controller.abort();
      },
    };
    this.current = pending;
    const retain = (cleanup: () => void) => {
      if (this.current === pending) cleanups.push(cleanup);
      else cleanup();
    };
    const invalidate = () => {
      if (this.current === pending && !pending.scope.isCurrent())
        this.next(null);
    };
    const subscription = this.account.subscribe(invalidate);
    retain(() => subscription.unsubscribe());
    retain(watchAIRequestService(invalidate));
    const timeout = setTimeout(() => {
      if (this.current === pending) this.next(null);
    }, 30_000);
    retain(() => clearTimeout(timeout));
    if (this.current === pending && pending.scope.isCurrent()) return pending;
    if (this.current === pending) this.next(null);
    return;
  }

  capture(request: AIChatParams): AIChatEventScope | undefined {
    const pending = this.current;
    if (!pending || pending.request !== request) return;
    if (pending.scope.isCurrent()) return pending.scope;
    this.next(null);
    return;
  }

  consume(request: AIChatParams) {
    const scope = this.capture(request);
    if (!scope || this.value !== request || this.current?.destination)
      return false;
    super.next(null);
    return scope.isCurrent();
  }

  /** Confirms that a consumed request is now shown in a chat. */
  acknowledge(scope: AIChatEventScope) {
    if (this.current?.scope === scope && scope.isCurrent())
      this.current.settle(true);
  }

  /** Resolves to false if a published request ended before any chat had it. */
  received(request: Readonly<Request>): Promise<boolean> {
    return this.receipts.get(request) ?? Promise.resolve(false);
  }

  isTransferring(request: AIChatParams) {
    return this.current?.request === request && !!this.current.destination;
  }

  transfer(request: AIChatParams, context: AIChatParams['context']) {
    const pending = this.current;
    if (
      !pending ||
      !this.capture(request) ||
      this.value !== request ||
      pending.transferred
    )
      return false;
    const { workspaceId, docId } = pending.host;
    if (!workspaceId || !docId) return false;
    pending.destination = { workspaceId, docId };
    pending.transferred = true;
    pending.request = copyRequest({
      ...pending.request,
      context: context ?? {},
      fromAnswer: true,
    });
    super.next(pending.request);
    return this.current === pending && pending.scope.isCurrent();
  }

  adopt(request: AIChatParams, host: AIChatParams['host']) {
    const pending = this.current;
    if (
      !pending?.destination ||
      !this.capture(request) ||
      this.value !== request
    )
      return false;
    const target = captureHost(host);
    if (
      !target.isCurrent() ||
      target.workspaceId !== pending.destination.workspaceId ||
      target.docId !== pending.destination.docId
    )
      return false;
    pending.host = target;
    pending.destination = undefined;
    pending.request = copyRequest({ ...pending.request, host });
    super.next(pending.request);
    return this.current === pending && pending.scope.isCurrent();
  }

  /** Ends a published request that no chat has taken yet. */
  withdraw(request: Readonly<Request>) {
    if (this.current?.request === request) this.next(null);
  }

  cancel(scope: AIChatEventScope) {
    if (this.current?.scope !== scope) return;
    this.next(null);
  }

  private stop(terminate: () => void) {
    this.stopping = true;
    try {
      this.revision++;
      const previous = this.current;
      this.current = undefined;
      previous?.dispose();
      super.next(null);
      terminate();
    } finally {
      this.stopping = false;
    }
  }

  override complete() {
    if (this.closed || this.isStopped || this.stopping) return;
    this.stop(() => super.complete());
  }

  override error(error: unknown) {
    if (this.closed || this.isStopped || this.stopping) return;
    this.stop(() => super.error(error));
  }

  override unsubscribe() {
    if (this.closed || this.stopping) return;
    this.stop(() => super.unsubscribe());
  }
}
