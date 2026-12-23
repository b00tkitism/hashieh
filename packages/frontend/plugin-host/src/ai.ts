import { PluginError } from './errors';
import type { Host } from './host';
import { type Entry, isEnabled, type Options } from './plugin';

export type AIErrorCode =
  | 'cancelled'
  | 'offline'
  | 'unavailable'
  | 'permission_denied'
  | 'quota'
  | 'timeout'
  | 'transport'
  | 'provider'
  | 'filtered'
  | 'invalid_request'
  | 'limit_exceeded'
  | 'stale_context'
  | 'busy'
  | 'tool_unavailable'
  | 'invalid_schema'
  | 'duplicate_request'
  | 'stale_proposal'
  | 'conflict'
  | 'tool_failed';

const messages: Record<AIErrorCode, string> = {
  cancelled: 'AI request cancelled.',
  offline: 'AI requires a network connection.',
  unavailable: 'AI is not available in this context.',
  permission_denied: 'AI permission is required.',
  quota: 'AI usage limit reached.',
  timeout: 'AI request timed out.',
  transport: 'AI connection interrupted. Retry the request.',
  provider: 'AI provider could not complete the request.',
  filtered: 'The AI provider declined to answer this request.',
  invalid_request: 'Invalid AI request.',
  limit_exceeded: 'The AI request or answer exceeded a size limit.',
  stale_context: 'AI context changed. Retry from the current document.',
  busy: 'Too many AI requests are running.',
  tool_unavailable: 'This AI action is no longer available.',
  invalid_schema: 'The AI action schema is invalid or unbounded.',
  duplicate_request: 'This AI action request has already been received.',
  stale_proposal:
    'This proposed edit has expired or changed. Request a new preview.',
  conflict: 'The document changed. Request a new preview.',
  tool_failed: 'The plugin could not complete this AI action.',
};

export class AIError extends PluginError {
  override readonly name = 'AIError';
  declare readonly code: AIErrorCode;

  /** `detail` can reach the chat. It must not quote notes or private data. */
  constructor(
    code: AIErrorCode,
    readonly detail?: string
  ) {
    super(code, detail ? `${messages[code]} ${detail}` : messages[code]);
  }
}

export type AIAvailability =
  /** `unknown` means that the server cannot tell a cut-off answer from a whole one. */
  | { available: true; finishReason?: 'unknown' }
  | { available: false; reason: AIErrorCode };

export type AIRequest = {
  prompt: string;
  context: readonly { label: string; text: string }[];
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputChars?: number;
};

export type AIInput = Pick<AIRequest, 'prompt' | 'context'> & {
  maxOutputChars: number;
};

export type AIScope = {
  account: string;
  workspaceId: string;
  docId?: string;
};

export type AIEvent = { type: 'text'; text: string } | { type: 'complete' };

export type AIAdapter = {
  availability(scope: AIScope, signal: AbortSignal): Promise<AIAvailability>;
  stream(
    input: AIInput,
    scope: AIScope,
    signal: AbortSignal
  ): AsyncIterable<AIEvent>;
};

export const aiLimits = Object.freeze({
  inputChars: 32_768,
  contextItems: 16,
  outputChars: 32_768,
  timeoutMs: 60_000,
  perPlugin: 2,
  total: 4,
});

export function safeAIError(
  error: unknown,
  fallback: AIErrorCode = 'provider'
): AIError {
  if (
    error &&
    typeof error === 'object' &&
    'name' in error &&
    error.name === 'AIError' &&
    'code' in error &&
    typeof error.code === 'string' &&
    Object.hasOwn(messages, error.code)
  ) {
    return new AIError(error.code as AIErrorCode);
  }
  return new AIError(fallback);
}

/**
 * An error from a session check. Only a confirmed change of account, server or
 * approval denies permission; a failed lookup is a network problem.
 */
export function sessionAIError(error: unknown): AIError {
  const code =
    error instanceof Error && 'code' in error ? error.code : undefined;
  if (error instanceof Error && error.name === 'PluginError') {
    if (code === 'offline' || code === 'timeout') {
      return new AIError(code);
    }
    if (code === 'unavailable') {
      return new AIError('transport');
    }
  }
  return safeAIError(error, 'permission_denied');
}

function integer(value: unknown, fallback: number, maximum: number) {
  const resolved = value === undefined ? fallback : value;
  if (
    typeof resolved !== 'number' ||
    !Number.isSafeInteger(resolved) ||
    resolved < 1 ||
    resolved > maximum
  ) {
    throw new AIError('invalid_request');
  }
  return resolved;
}

function prepare(request: AIRequest) {
  if (
    !request ||
    typeof request.prompt !== 'string' ||
    !request.prompt.trim() ||
    !Array.isArray(request.context) ||
    request.context.length > aiLimits.contextItems
  ) {
    throw new AIError('invalid_request');
  }
  let size = request.prompt.length;
  const context = request.context.map(item => {
    if (
      !item ||
      typeof item.label !== 'string' ||
      !item.label.trim() ||
      item.label.length > 200 ||
      typeof item.text !== 'string'
    ) {
      throw new AIError('invalid_request');
    }
    size += item.label.length + item.text.length;
    return Object.freeze({ label: item.label, text: item.text });
  });
  if (size > aiLimits.inputChars) {
    throw new AIError('limit_exceeded');
  }
  if (
    request.signal !== undefined &&
    (!request.signal ||
      typeof request.signal.aborted !== 'boolean' ||
      typeof request.signal.addEventListener !== 'function' ||
      typeof request.signal.removeEventListener !== 'function')
  ) {
    throw new AIError('invalid_request');
  }
  const input: AIInput = Object.freeze({
    prompt: request.prompt,
    context: Object.freeze(context),
    maxOutputChars: integer(request.maxOutputChars, 8192, aiLimits.outputChars),
  });
  return {
    input,
    timeoutMs: integer(request.timeoutMs, 30_000, aiLimits.timeoutMs),
    signal: request.signal,
  };
}

const running = new WeakMap<
  Host,
  { total: number; owners: Map<Entry, number> }
>();

export function aiAuthorization(
  host: Host,
  entry: Entry,
  options: Options,
  capability: 'ai.generate' | 'ai.tools'
) {
  const { lifetime, manifest, source } = entry;
  const account = host.account;
  const installation = entry.installation;
  const approval = source.approval;

  return () => {
    if (lifetime.signal.aborted) {
      throw new AIError('cancelled');
    }
    if (
      !host.grants.has(entry, capability) ||
      host.entries.get(manifest.id) !== entry ||
      !isEnabled(entry.status) ||
      !source.enabled ||
      !source.installed ||
      source.approval !== approval ||
      options.storage.getItem(`installation:${manifest.id}`) !== installation ||
      (source.savedApproval !== undefined &&
        options.storage.getItem(`enabled:${manifest.id}`) !== approval)
    ) {
      throw new AIError('permission_denied');
    }
    if (host.account !== account) {
      throw new AIError('stale_context');
    }
    try {
      host.server?.checkServer();
      source.checkApproval?.();
    } catch {
      throw new AIError('permission_denied');
    }
  };
}

export function aiContext(host: Host, entry: Entry, options: Options) {
  const { lifetime, source } = entry;
  const approved = aiAuthorization(host, entry, options, 'ai.generate');

  function operation(external: AbortSignal | undefined, timeoutMs: number) {
    approved();
    if (host.ai.isRunning()) {
      throw new AIError('permission_denied');
    }
    if (external?.aborted) {
      throw new AIError('cancelled');
    }
    const account = host.aiAccount;
    const workspace = host.binding.workspace;
    const workspaceRevision = host.binding.workspaceRevision;
    const docId = host.binding.activeDocId;
    const adapter = options.ai;
    if (!account || !workspace || !adapter) {
      throw new AIError('unavailable');
    }
    const scope: AIScope = Object.freeze({
      account,
      workspaceId: workspace.id,
      docId,
    });
    const state = running.get(host) ?? {
      total: 0,
      owners: new Map<Entry, number>(),
    };
    const count = state.owners.get(entry) ?? 0;
    if (state.total >= aiLimits.total || count >= aiLimits.perPlugin) {
      throw new AIError('busy');
    }
    running.set(host, state);
    state.total++;
    state.owners.set(entry, count + 1);
    const controller = new AbortController();
    const { signal } = controller;
    const cleanups: (() => void)[] = [];
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      for (const dispose of cleanups.splice(0).reverse()) dispose();
      state.total--;
      const remaining = (state.owners.get(entry) ?? 1) - 1;
      if (remaining) state.owners.set(entry, remaining);
      else state.owners.delete(entry);
      if (!state.total) running.delete(host);
    };
    const abort = (error: AIError) => {
      if (!signal.aborted) controller.abort(error);
      cleanup();
    };
    const assert = () => {
      if (signal.aborted) throw signal.reason;
      approved();
      if (
        host.aiAccount !== account ||
        host.binding.workspace !== workspace ||
        host.binding.workspaceRevision !== workspaceRevision ||
        host.binding.activeDocId !== docId
      ) {
        throw new AIError('stale_context');
      }
    };
    const recheck = () => {
      try {
        assert();
      } catch (error) {
        abort(safeAIError(error));
      }
    };
    const cancel = () => abort(new AIError('cancelled'));
    for (const watched of [external, lifetime.signal]) {
      watched?.addEventListener('abort', cancel, { once: true });
      cleanups.push(() => watched?.removeEventListener('abort', cancel));
    }
    cleanups.push(
      host.updates.subscribe(recheck),
      host.binding.opened.subscribe(recheck),
      host.binding.closed.subscribe(recheck),
      host.binding.activeChanged.subscribe(recheck)
    );
    const timer = setTimeout(() => abort(new AIError('timeout')), timeoutMs);
    const decisionTimer = setInterval(recheck, 100);
    cleanups.push(
      () => clearTimeout(timer),
      () => clearInterval(decisionTimer)
    );

    const wait = <T>(run: () => T | PromiseLike<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        try {
          assert();
        } catch (error) {
          reject(error);
          return;
        }
        const interrupted = () => {
          signal.removeEventListener('abort', interrupted);
          reject(signal.reason);
        };
        signal.addEventListener('abort', interrupted, { once: true });
        Promise.resolve()
          .then(() => {
            assert();
            return run();
          })
          .then(value => {
            try {
              assert();
              resolve(value);
            } catch (error) {
              reject(error);
            }
          }, reject)
          .finally(() => signal.removeEventListener('abort', interrupted));
      });

    const ready = async () => {
      try {
        await wait(() => source.checkSession?.());
      } catch (error) {
        throw sessionAIError(error);
      }
      const result = await wait(() => adapter.availability(scope, signal));
      if (!result || typeof result.available !== 'boolean') {
        throw new AIError('provider');
      }
      if (!result.available) {
        throw new AIError(
          Object.hasOwn(messages, result.reason) ? result.reason : 'provider'
        );
      }
      return result.finishReason === 'unknown'
        ? { available: true as const, finishReason: result.finishReason }
        : { available: true as const };
    };
    return { adapter, scope, signal, wait, ready, cancel, assert };
  }

  function stream(request: AIRequest): AsyncIterableIterator<string> {
    const prepared = prepare(request);
    let task: ReturnType<typeof operation> | undefined;
    const iterator = (async function* () {
      let upstream: AsyncIterator<AIEvent> | undefined;
      try {
        task = operation(prepared.signal, prepared.timeoutMs);
        await task.ready();
        const providerIterator = task.adapter
          .stream(prepared.input, task.scope, task.signal)
          [Symbol.asyncIterator]();
        upstream = providerIterator;
        let length = 0;
        while (true) {
          const event = await task.wait(() => providerIterator.next());
          if (event.done) throw new AIError('transport');
          if (event.value?.type === 'complete') {
            // An empty answer must not replace somebody's text.
            if (!length) throw new AIError('provider');
            return;
          }
          if (
            event.value?.type !== 'text' ||
            typeof event.value.text !== 'string'
          ) {
            throw new AIError('provider');
          }
          length += event.value.text.length;
          if (length > prepared.input.maxOutputChars) {
            throw new AIError('limit_exceeded');
          }
          if (event.value.text) yield event.value.text;
          task.assert();
        }
      } catch (error) {
        throw safeAIError(error);
      } finally {
        task?.cancel();
        try {
          void Promise.resolve(upstream?.return?.()).catch(() => {});
        } catch {}
      }
    })();
    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      next: () => iterator.next(),
      return: () => {
        task?.cancel();
        return iterator.return();
      },
      throw: error => {
        task?.cancel();
        return iterator.throw(safeAIError(error));
      },
    };
  }

  return {
    async availability(): Promise<AIAvailability> {
      let task: ReturnType<typeof operation> | undefined;
      try {
        task = operation(undefined, 5000);
        return await task.ready();
      } catch (error) {
        return { available: false, reason: safeAIError(error).code };
      } finally {
        task?.cancel();
      }
    },
    stream,
    async generate(request: AIRequest): Promise<string> {
      let text = '';
      for await (const chunk of stream(request)) text += chunk;
      return text;
    },
  };
}
