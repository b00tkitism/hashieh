import type { EditorHost } from '@blocksuite/affine/std';

import {
  type AIChatContent,
  type AIChatEvent,
  type AIChatInput,
  type AIUsage,
  prepareChat,
} from './ai-chat';
import {
  type AIControlsRecord,
  aiPlace,
  type AIUsageEntry,
  checkBudget,
  checkModel,
  publicControls,
  readAIControls,
  startAIUsage,
  watchAIAllowance,
  watchAIControls,
} from './ai-controls-store';
import {
  AIError,
  type AIErrorCode,
  isAIErrorCode,
  safeAIError,
} from './ai-error';
import { plainText } from './ai-schema';
import type { Host } from './host';
import { type Entry, isEnabled, type Options } from './plugin';
import { isDenied } from './read-permission';
import type { WorkspaceInfo } from './workspace';

export { AIError, type AIErrorCode, safeAIError } from './ai-error';

export type AIAvailability =
  | {
      available: true;
      /** Absent if the server is too old for `chat`. */
      chat?: true;
      /** How much text one request may hold. 32,768 if it is absent. */
      maxInputChars?: number;
      /** `unknown` means that the server cannot tell a cut-off answer from a whole one. */
      finishReason?: 'unknown';
    }
  | { available: false; reason: AIErrorCode };

export type AIQuota = { used: number; limit: number | null };

export type AISearchHit = {
  docId: string;
  blockId?: string;
  title: string;
  excerpt: string;
  score: number;
};

/** What ends a request, apart from the answer. */
export type AIRequestLimits = {
  scope?: 'document' | 'workspace';
  signal?: AbortSignal;
  timeoutMs?: number;
  maxDurationMs?: number;
  maxOutputChars?: number;
};

export type AIRequest = AIRequestLimits & {
  prompt: string;
  context: readonly { label: string; text: string }[];
};

export type AIChatRequest = AIRequestLimits & AIChatContent;

export type AIInput = Pick<AIRequest, 'prompt' | 'context'> & {
  maxOutputChars: number;
};

export type AIScope = {
  account: string;
  workspaceId: string;
  docId?: string;
};

export type AIEvent =
  | { type: 'text'; text: string }
  /** The server works, but has no text for the plugin. Resets the timeout. */
  | { type: 'activity' }
  | { type: 'complete' };

/** Input and values are as the model gave them, or absent if not JSON. */
export type AIChatAdapterEvent =
  | Exclude<AIEvent, { type: 'complete' }>
  | { type: 'tool-call'; id: string; name: string; input?: unknown }
  | { type: 'object'; value?: unknown }
  | { type: 'complete'; reason: 'stop' | 'tool-calls'; usage?: AIUsage };

/** What `openChat` puts in the message that the user can then send. */
export type AIChatDraft = {
  prompt: string;
  markdown: string;
  /** The note beside which the chat opens. Without one, on its own page. */
  host?: EditorHost;
};

export type AIAdapter = {
  /**
   * With `starting`, a request follows with the same signal. The adapter can
   * leave out what the server will check then anyway.
   */
  availability(
    scope: AIScope,
    signal: AbortSignal,
    starting?: boolean,
    approvedModels?: readonly string[]
  ): Promise<AIAvailability>;
  /** Resolved managed route for this exact generation. Missing means automatic. */
  selectedModel?(signal: AbortSignal): string | undefined;
  /** Available managed routes, for the user's settings panel only. */
  models?(scope: AIScope, signal: AbortSignal): Promise<string[]>;
  stream(
    input: AIInput,
    scope: AIScope,
    signal: AbortSignal
  ): AsyncIterable<AIEvent>;
  /** Without it, `chat` is unavailable. */
  chat?(
    input: AIChatInput,
    scope: AIScope,
    signal: AbortSignal
  ): AsyncIterable<AIChatAdapterEvent>;
  quota?(scope: AIScope, signal: AbortSignal): Promise<AIQuota | undefined>;
  search?(
    query: string,
    limit: number,
    scope: AIScope,
    signal: AbortSignal
  ): Promise<AISearchHit[]>;
  /**
   * Opens the app's own chat and adds to what the user has typed there. Sends
   * nothing. False if there is no chat.
   */
  openChat?(input: AIChatDraft, signal: AbortSignal): Promise<boolean>;
  /** Why requests would fail, as far as this device can tell. */
  problem?(scope: AIScope): AIErrorCode | undefined;
  /** Reports changes that `problem` may show. It can report too much. */
  watch?(listener: () => void): () => void;
};

export const chatDraftLimits = Object.freeze({
  prompt: 8000,
  items: 8,
  label: 100,
  context: 32_768,
});

type AIContextItem = AIRequest['context'][number];

function chatDraft(prompt: unknown, context: unknown): AIChatDraft {
  const invalid = (message: string): never => {
    throw new AIError('invalid_request', message);
  };
  const text = prompt ?? '';
  const items = context ?? [];
  if (typeof text !== 'string') {
    return invalid('prompt must be text.');
  }
  if (!Array.isArray(items)) {
    return invalid('context must be a list.');
  }
  const parts = items.map((item: Partial<AIContextItem> | null) =>
    typeof item?.label === 'string' &&
    typeof item.text === 'string' &&
    plainText(item.label, chatDraftLimits.label) &&
    item.text.trim()
      ? `${plainText(item.label, chatDraftLimits.label)}:\n\n${item.text.trim()}`
      : invalid('Each item of context needs a label and a text.')
  );
  const markdown = parts.join('\n\n');
  if (
    text.length > chatDraftLimits.prompt ||
    items.length > chatDraftLimits.items ||
    markdown.length > chatDraftLimits.context
  ) {
    throw new AIError('limit_exceeded');
  }
  return { prompt: text.trim(), markdown };
}

export const aiLimits = Object.freeze({
  inputChars: 32_768,
  /** For servers that report how much they accept. */
  maxInputChars: 262_144,
  contextItems: 16,
  outputChars: 32_768,
  timeoutMs: 60_000,
  maxDurationMs: 300_000,
  perPlugin: 2,
  total: 4,
});

/**
 * How long a request may take to reach the server, at 64 kbit/s. The browser
 * does not say how much it has sent, and the server is silent until it has all.
 * `chars` take up to 3 bytes each. Files are base64 already.
 */
const sendingMs = (chars: number, fileChars = 0) =>
  Math.ceil((chars * 3 + fileChars) / 8);

/** Keeps the details that this host wrote itself, for the plugin's author. */
const requestError = (error: unknown) =>
  error instanceof AIError ? error : safeAIError(error);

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

function requestLimits(request: AIRequestLimits) {
  const { signal, scope = 'document' } = request;
  if (
    signal !== undefined &&
    (!signal ||
      typeof signal.aborted !== 'boolean' ||
      typeof signal.addEventListener !== 'function' ||
      typeof signal.removeEventListener !== 'function')
  ) {
    throw new AIError('invalid_request');
  }
  if (scope !== 'document' && scope !== 'workspace') {
    throw new AIError('invalid_request');
  }
  return {
    signal,
    scope,
    maxOutputChars: integer(request.maxOutputChars, 8192, aiLimits.outputChars),
    timeoutMs: integer(request.timeoutMs, 30_000, aiLimits.timeoutMs),
    maxDurationMs: integer(
      request.maxDurationMs,
      120_000,
      aiLimits.maxDurationMs
    ),
  };
}

function assertSize(size: number, maximum: number) {
  if (size > maximum) throw new AIError('limit_exceeded');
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
  // The server may accept less. That is known only once it has answered.
  assertSize(size, aiLimits.maxInputChars);
  const limits = requestLimits(request);
  const input: AIInput = Object.freeze({
    prompt: request.prompt,
    context: Object.freeze(context),
    maxOutputChars: limits.maxOutputChars,
  });
  return { input, size, limits };
}

const running = new WeakMap<
  Host,
  { total: number; owners: Map<Entry, number> }
>();

export function aiAuthorization(
  host: Host,
  entry: Entry,
  options: Options,
  /** Without one, only that the plugin is the one that the user approved. */
  capability?: 'ai.generate' | 'ai.tools'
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
      (capability && !host.grants.has(entry, capability)) ||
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

  /**
   * Holds one of the slots and watches everything a request depends on.
   * `timeoutMs` counts from the last sign of life, `maxDurationMs` in all.
   * Sending the request gets extra time, see `sendingMs`.
   */
  function operation({
    signal: external,
    timeoutMs,
    maxDurationMs = timeoutMs,
    scope: bound = 'document',
  }: AIRequestLimits & { timeoutMs: number }) {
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
    const docId = bound === 'document' ? host.binding.activeDocId : undefined;
    const adapter = options.ai;
    if (!account || !workspace || !adapter) {
      throw new AIError('unavailable');
    }
    const scope: AIScope = Object.freeze({
      account,
      workspaceId: workspace.id,
      ...(bound === 'document' ? { docId } : {}),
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
    const place = aiPlace(host, entry.manifest);
    type Status = Exclude<AIUsageEntry['status'], 'started'>;
    let end: ((status: Status) => Promise<void>) | undefined;
    const finish = (status: Status) => {
      const save = end;
      end = undefined;
      // The charged attempt is durable. A later storage failure leaves
      // "started", never a guessed outcome or a refund.
      save?.(status).catch(() => {});
    };
    const abort = (error: AIError) => {
      finish(error.code === 'cancelled' ? 'cancelled' : 'failed');
      if (!signal.aborted) controller.abort(error);
      cleanup();
    };
    /** What the answer depends on, also after the request has ended. */
    const assertCurrent = () => {
      if (external?.aborted) throw new AIError('cancelled');
      approved();
      if (
        host.aiAccount !== account ||
        host.binding.workspace !== workspace ||
        host.binding.workspaceRevision !== workspaceRevision ||
        (bound === 'document' && host.binding.activeDocId !== docId)
      ) {
        throw new AIError('stale_context');
      }
    };
    const assert = () => {
      if (signal.aborted) throw signal.reason;
      assertCurrent();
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
    const expire = () => abort(new AIError('timeout'));
    const deadline = setTimeout(expire, maxDurationMs);
    let idle = setTimeout(expire, timeoutMs);
    /** Starts the time for the next sign of life. */
    const touch = (extraMs = 0) => {
      if (closed) return;
      clearTimeout(idle);
      idle = setTimeout(expire, timeoutMs + extraMs);
    };
    const decisionTimer = setInterval(recheck, 100);
    cleanups.push(
      () => clearTimeout(deadline),
      () => clearTimeout(idle),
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

    let controls: AIControlsRecord | undefined;
    let model: string | null = null;
    const budget = async () => {
      cleanups.push(
        watchAIControls(place, notice => {
          if (notice === 'policy') abort(new AIError('stale_context'));
        })
      );
      controls = await wait(() => readAIControls(place, signal));
      checkBudget(controls);
      return controls;
    };
    const begin = async (kind: AIUsageEntry['kind']) => {
      const row = controls ?? (await budget());
      await wait(async () => {
        end = await startAIUsage(
          place,
          row.revision,
          kind,
          model,
          assert,
          signal
        );
        if (signal.aborted) finish('cancelled');
      });
      assert();
    };
    const ready = async (
      starting: boolean
    ): Promise<Extract<AIAvailability, { available: true }>> => {
      try {
        await wait(() => source.checkSession?.());
      } catch (error) {
        throw sessionAIError(error);
      }
      const row = await budget();
      const result = await wait(() =>
        adapter.availability(
          scope,
          signal,
          starting,
          row.approvedModels ?? undefined
        )
      );
      if (!result || typeof result.available !== 'boolean') {
        throw new AIError('provider');
      }
      if (!result.available) {
        throw new AIError(
          isAIErrorCode(result.reason) ? result.reason : 'provider'
        );
      }
      model = adapter.selectedModel?.(signal) ?? null;
      checkModel(row, model);
      const { maxInputChars, chat, finishReason } = result;
      return {
        available: true,
        ...(chat && adapter.chat ? { chat } : {}),
        ...(typeof maxInputChars === 'number' && maxInputChars > 0
          ? { maxInputChars: Math.min(maxInputChars, aiLimits.maxInputChars) }
          : {}),
        ...(finishReason === 'unknown' ? { finishReason } : {}),
      };
    };
    return {
      adapter,
      scope,
      signal,
      wait,
      ready,
      begin,
      finish,
      touch,
      cancel,
      assert,
      assertCurrent,
    };
  }

  type Operation = ReturnType<typeof operation>;

  /** An iterator that stops its request at once, also while one is pending. */
  function closable<T>(
    limits: AIRequestLimits & { timeoutMs: number },
    run: (task: Operation) => AsyncGenerator<T, void>
  ): AsyncIterableIterator<T> {
    let task: Operation | undefined;
    const iterator = (async function* () {
      try {
        task = operation(limits);
        yield* run(task);
      } catch (error) {
        task?.finish('failed');
        throw requestError(error);
      } finally {
        task?.cancel();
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

  /** The events of an adapter, while the request is allowed to go on. */
  async function* received<T>(
    task: Operation,
    source: AsyncIterable<T>,
    extraMs: number
  ) {
    const upstream = source[Symbol.asyncIterator]();
    try {
      task.touch(extraMs);
      while (true) {
        const event = await task.wait(() => upstream.next());
        if (event.done) throw new AIError('transport');
        task.touch();
        yield event.value;
        task.assert();
        // A slow reader is not a silent model.
        task.touch();
      }
    } finally {
      try {
        void Promise.resolve(upstream.return?.()).catch(() => {});
      } catch {}
    }
  }

  function textOf(event: { type: 'text'; text: string }) {
    if (typeof event.text !== 'string') throw new AIError('provider');
    return event.text;
  }

  function stream(request: AIRequest): AsyncIterableIterator<string> {
    const { input, size, limits } = prepare(request);
    return closable(limits, async function* (task) {
      const { maxInputChars = aiLimits.inputChars } = await task.ready(true);
      assertSize(size, maxInputChars);
      let length = 0;
      await task.begin('text');
      const source = task.adapter.stream(input, task.scope, task.signal);
      for await (const event of received(task, source, sendingMs(size))) {
        switch (event?.type) {
          case 'activity':
            break;
          case 'text': {
            const text = textOf(event);
            length += text.length;
            assertSize(length, input.maxOutputChars);
            if (text) yield text;
            break;
          }
          case 'complete':
            // An empty answer must not replace somebody's text.
            if (!length) throw new AIError('provider');
            task.finish('complete');
            return;
          default:
            throw new AIError('provider');
        }
      }
    });
  }

  function chat(request: AIChatRequest): AsyncIterableIterator<AIChatEvent> {
    const prepared = prepareChat(request);
    assertSize(prepared.size, aiLimits.maxInputChars);
    const limits = requestLimits(request);
    return closable(limits, async function* (task) {
      const { chat, maxInputChars = aiLimits.inputChars } =
        await task.ready(true);
      const { adapter } = task;
      if (!chat || !adapter.chat) throw new AIError('unavailable');
      assertSize(prepared.size, maxInputChars);
      const input = await task.wait(() =>
        prepared.input(limits.maxOutputChars)
      );
      let length = 0;
      let answer: { value?: unknown } | undefined;
      const calls: { id: string; name: string; input?: unknown }[] = [];
      let end: Extract<AIChatEvent, { type: 'finish' }> | undefined;
      await task.begin('chat');
      const source = adapter.chat(input, task.scope, task.signal);
      const fileChars = input.messages
        .flatMap(message => (message.role === 'user' && message.files) || [])
        .reduce((sum, file) => sum + file.data.length, 0);
      const extraMs = sendingMs(prepared.size, fileChars);
      for await (const event of received(task, source, extraMs)) {
        if (event?.type === 'text') {
          const text = textOf(event);
          length += text.length;
          assertSize(length, limits.maxOutputChars);
          // With a schema, text is not an answer but talk around it.
          if (text && !prepared.hasSchema) yield { type: 'text', text };
        } else if (event?.type === 'tool-call') {
          calls.push(event);
          if (calls.length > 32) throw new AIError('limit_exceeded');
        } else if (event?.type === 'object') {
          answer = event;
        } else if (event?.type === 'complete') {
          const { reason, usage } = event;
          end = { type: 'finish', reason, ...(usage ? { usage } : {}) };
          break;
        } else if (event?.type !== 'activity') {
          throw new AIError('provider');
        }
      }
      // Everything is checked before the plugin gets the first call, so that it
      // never runs half of a step.
      const last: AIChatEvent[] = [];
      if (end?.reason === 'tool-calls') {
        const ids = new Set<string>();
        for (const { id, name, input } of calls) {
          // Some models number the calls of each answer alike.
          let unique = id;
          for (let copy = 2; ids.has(unique); copy++) unique = `${id}-${copy}`;
          ids.add(unique);
          const call = prepared.toolCall(unique, name, input);
          last.push({ type: 'tool-call', ...call });
        }
        if (!last.length) throw new AIError('provider');
      } else if (end?.reason !== 'stop' || calls.length) {
        throw new AIError('provider');
      } else if (prepared.hasSchema) {
        const value = prepared.answer(answer?.value);
        assertSize(JSON.stringify(value).length, limits.maxOutputChars);
        last.push({ type: 'object', value });
      }
      last.push(end);
      task.finish('complete');
      // The request is over. The plugin may take its time with the tools, and
      // they can send requests of their own.
      task.cancel();
      for (const event of last) {
        task.assertCurrent();
        yield event;
      }
    });
  }

  async function once<T>(
    limits: Omit<AIRequestLimits, 'maxOutputChars'> & { timeoutMs: number },
    run: (task: Operation) => Promise<T>
  ): Promise<T> {
    let task: Operation | undefined;
    try {
      task = operation(limits);
      return await run(task);
    } catch (error) {
      task?.finish('failed');
      throw requestError(error);
    } finally {
      task?.cancel();
    }
  }

  /** What `onDidChangeAvailability` compares. It costs no request. */
  function localState() {
    try {
      approved();
    } catch (error) {
      return safeAIError(error).code;
    }
    const account = host.aiAccount;
    const workspace = host.binding.workspace;
    if (!account || !workspace || !options.ai) return 'unavailable';
    const scope = { account, workspaceId: workspace.id };
    return options.ai.problem?.(scope) ?? JSON.stringify(scope);
  }

  /** `ctx.search.semantic`. The text goes to the same AI as a request. */
  async function semantic(
    ws: WorkspaceInfo,
    text: string,
    { limit, signal }: { limit?: number; signal?: AbortSignal } = {}
  ): Promise<AISearchHit[]> {
    const workspace = host.binding.require(ws);
    const query = typeof text === 'string' ? text.trim() : '';
    if (!query) throw new AIError('invalid_request');
    assertSize(query.length, 2000);
    const count = integer(limit, 10, 20);
    const limits = requestLimits({ signal, scope: 'workspace' });
    return await once(limits, async task => {
      const { adapter, scope } = task;
      if (!adapter.search) throw new AIError('unavailable');
      try {
        await task.wait(() => source.checkSession?.());
      } catch (error) {
        throw sessionAIError(error);
      }
      await task.begin('search');
      const hits = await task.wait(
        () => adapter.search?.(query, count, scope, task.signal) ?? []
      );
      task.finish('complete');
      return hits
        .filter(
          ({ docId }) =>
            // The server checked too, but may not know the latest refusal.
            host.binding.hasDocument(docId) &&
            !isDenied(host.binding, workspace, docId)
        )
        .map(({ docId, blockId, title, excerpt, score }) => ({
          docId,
          ...(blockId ? { blockId } : {}),
          title,
          excerpt,
          score,
        }));
    });
  }

  /** Whatever goes wrong with the chat, nothing has been sent. */
  async function openChat(
    { prompt, context }: { prompt?: string; context?: AIContextItem[] } = {},
    { signal }: { signal?: AbortSignal } = {}
  ): Promise<boolean> {
    // The user reads the text and decides, so it needs no permission.
    aiAuthorization(host, entry, options)();
    if (host.ai.isRunning()) {
      throw new AIError('permission_denied');
    }
    const input = chatDraft(prompt, context);
    const workspace = host.binding.workspace;
    if (!workspace || host.isShared || !options.ai?.openChat) {
      return false;
    }
    const either = signal
      ? AbortSignal.any([signal, lifetime.signal])
      : lifetime.signal;
    if (either.aborted) {
      throw new AIError('cancelled');
    }
    const editor = host.binding.view?.()?.host;
    const opened = await options.ai.openChat(
      { ...input, ...(editor && { host: editor }) },
      either
    );
    if (either.aborted) {
      throw new AIError('cancelled');
    }
    return opened;
  }

  const api = {
    openChat,
    async controls({ signal }: { signal?: AbortSignal } = {}) {
      approved();
      const workspace = host.binding.workspace;
      const revision = host.binding.workspaceRevision;
      const place = aiPlace(host, entry.manifest);
      const account = host.aiAccount;
      const check = () => {
        approved();
        if (signal?.aborted) throw new AIError('cancelled');
        if (host.ai.isRunning() || host.isShared)
          throw new AIError('permission_denied');
        if (!workspace) throw new AIError('unavailable');
        if (
          host.aiAccount !== account ||
          aiPlace(host, entry.manifest).db !== place.db ||
          host.binding.workspace !== workspace ||
          host.binding.workspaceRevision !== revision
        )
          throw new AIError('stale_context');
      };
      check();
      const row = await readAIControls(
        place,
        signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
      );
      check();
      return publicControls(place, row);
    },
    async availability({
      signal,
    }: { signal?: AbortSignal } = {}): Promise<AIAvailability> {
      try {
        const limits = { ...requestLimits({ signal }), timeoutMs: 5000 };
        return await once({ ...limits, maxDurationMs: 5000 }, task =>
          task.ready(false)
        );
      } catch (error) {
        return { available: false, reason: safeAIError(error).code };
      }
    },
    onDidChangeAvailability(fn: () => void) {
      if (typeof fn !== 'function') throw new AIError('invalid_request');
      const notify = lifetime.timed('event:ai.availability', fn);
      let last = localState();
      let isQueued = false;
      let isDisposed = false;
      let unwatch: (() => void) | undefined;
      let controlsOwner: string | undefined;
      let controlsStop: (() => void) | undefined;
      let pendingChange: string | undefined;
      const followControls = () => {
        let place: ReturnType<typeof aiPlace> | undefined;
        try {
          approved();
          if (host.binding.workspace && host.aiAccount)
            place = aiPlace(host, entry.manifest);
        } catch {}
        if (place?.db === controlsOwner) return;
        controlsStop?.();
        controlsOwner = place?.db;
        controlsStop =
          place &&
          watchAIAllowance(place, () => {
            pendingChange = place?.db;
            changed();
          });
      };
      // Signing out changes several things at once, which is one event.
      const changed = () => {
        if (isQueued || isDisposed) return;
        isQueued = true;
        queueMicrotask(() => {
          isQueued = false;
          if (isDisposed) return;
          followControls();
          const controlChange =
            pendingChange !== undefined && pendingChange === controlsOwner;
          pendingChange = undefined;
          const state = localState();
          if (state === last && !controlChange) return;
          last = state;
          // `timed` has reported what the plugin throws.
          try {
            notify();
          } catch {}
        });
      };
      // The adapter watches the server of the open workspace.
      const follow = () => {
        unwatch?.();
        unwatch = options.ai?.watch?.(changed);
        changed();
      };
      const subscriptions = [
        host.updates.subscribe(changed),
        host.binding.opened.subscribe(follow),
        host.binding.closed.subscribe(follow),
      ];
      followControls();
      follow();
      return lifetime.add(() => {
        controlsStop?.();
        isDisposed = true;
        unwatch?.();
        for (const unsubscribe of subscriptions) unsubscribe();
      }, 'event:ai.availability');
    },
    async quota({ signal }: { signal?: AbortSignal } = {}): Promise<
      AIQuota | undefined
    > {
      const limits = requestLimits({ signal, scope: 'workspace' });
      return await once(limits, async task => {
        try {
          await task.wait(() => source.checkSession?.());
        } catch (error) {
          throw sessionAIError(error);
        }
        const quota = await task.wait(() =>
          task.adapter.quota?.(task.scope, task.signal)
        );
        return quota && { used: quota.used, limit: quota.limit };
      });
    },
    chat,
    stream,
    async generate(request: AIRequest): Promise<string> {
      let text = '';
      for await (const chunk of stream(request)) text += chunk;
      return text;
    },
  };
  return { api, semantic };
}
